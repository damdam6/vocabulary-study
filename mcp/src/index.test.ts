/**
 * OAuth 연결을 Worker 진입점(index.ts)으로 끝까지 돈다 — 클라이언트 등록, 승인 화면(비밀번호),
 * 코드 교환, MCP 호출, 토큰 갱신. OAuth 규격 자체는 라이브러리 몫이라 여기서는 이 Worker가 정한
 * 것만 본다: 승인 순서와 handle, grant에 넣는 props, /mcp 보호, 비밀번호 증표 확인.
 * KV·내부 RPC(VocaInternal)·시도 제한은 메모리 대역이다.
 */

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContentType } from "../../shared/registration.ts";
import type { VocaGrant, VocaInternalApi } from "../../shared/vocaInternal.ts";
import { formActionSources } from "./consentPage.ts";
import type { McpEnv } from "./env.ts";
import worker from "./index.ts";

const BASE = "http://localhost";
const REDIRECT = "http://127.0.0.1:9/cb";

/** KV 대역 — 라이브러리가 쓰는 get(json)·put(만료·메타데이터)·delete·list(prefix)만. */
class MemoryKV {
  #entries = new Map<string, { value: string; metadata?: unknown; expiresAt?: number }>();

  #live(key: string) {
    const entry = this.#entries.get(key);
    if (entry?.expiresAt !== undefined && entry.expiresAt <= Date.now() / 1000) {
      this.#entries.delete(key);
      return undefined;
    }
    return entry;
  }

  async get(key: string, options?: string | { type?: string }) {
    const entry = this.#live(key);
    if (!entry) return null;
    const type = typeof options === "string" ? options : options?.type;
    return type === "json" ? JSON.parse(entry.value) : entry.value;
  }

  async put(key: string, value: string, options: { expirationTtl?: number; expiration?: number; metadata?: unknown } = {}) {
    const expiresAt = options.expirationTtl !== undefined ? Date.now() / 1000 + options.expirationTtl : options.expiration;
    this.#entries.set(key, { value, metadata: options.metadata, expiresAt });
  }

  async delete(key: string) {
    this.#entries.delete(key);
  }

  async list(options: { prefix?: string } = {}) {
    const names = [...this.#entries.keys()].filter((name) => name.startsWith(options.prefix ?? "") && this.#live(name)).sort();
    return { keys: names.map((name) => ({ name, metadata: this.#entries.get(name)!.metadata })), list_complete: true, cacheStatus: null };
  }
}

interface FakeProfile {
  id: string;
  name: string;
  password: string;
  contentType: ContentType;
}

/** VocaInternal 대역. 증표는 "ID|비밀번호"라 비밀번호가 바뀌면 맞지 않는다(실제는 HMAC, worker 쪽 테스트). */
function fakeVoca(profiles: FakeProfile[]) {
  const tagOf = (profile: FakeProfile) => `${profile.id}|${profile.password}`;
  const find = (grant: VocaGrant) => profiles.find((profile) => profile.id === grant.profileId && tagOf(profile) === grant.credentialTag);
  const contextCalls: VocaGrant[] = [];
  const unused = async (): Promise<never> => { throw new Error("not used in this test"); };
  const voca: VocaInternalApi = {
    authenticate: async (password) => {
      const profile = profiles.find((candidate) => candidate.password === password);
      return profile ? { id: profile.id, name: profile.name, contentType: profile.contentType, credentialTag: tagOf(profile) } : null;
    },
    verifyGrant: async (grant) => find(grant) !== undefined,
    getContext: async (grant) => {
      contextCalls.push(grant);
      const profile = find(grant);
      if (!profile) return { ok: false, code: "grant_revoked", error: "다시 연결하세요." };
      return { ok: true, profile: { id: profile.id, name: profile.name, contentType: profile.contentType }, tabs: [] };
    },
    createTab: unused,
    updateTabSettings: unused,
    registerWords: unused,
  };
  return { voca, contextCalls };
}

function makeEnv(voca: VocaInternalApi): McpEnv {
  return {
    OAUTH_KV: new MemoryKV(),
    VOCA: voca,
    LOGIN_LIMITER: { limit: async () => ({ success: true }) },
  } as unknown as McpEnv;
}

const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;

function call(env: McpEnv, path: string, init?: RequestInit): Promise<Response> {
  const request = new Request(new URL(path, BASE), init);
  // Node의 Request는 Host 헤더를 채우지 않는다 — workerd처럼 넣는다.
  const headers = new Headers(request.headers);
  headers.set("host", new URL(request.url).host);
  return worker.fetch(new Request(request, { headers }) as Parameters<typeof worker.fetch>[0], env, ctx);
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString("base64url");
}

async function registerClient(env: McpEnv): Promise<string> {
  const res = await call(env, "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test Client",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** 승인 화면을 연다. 브라우저처럼 쿠키와 폼의 handle을 기억해 둔다. */
async function openConsent(env: McpEnv, clientId: string) {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "state-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
    scope: "voca:write",
  });
  const path = `/authorize?${query}`;
  const res = await call(env, path);
  const html = await res.text();
  const cookie = res.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1] ?? "";
  const csp = res.headers.get("content-security-policy") ?? "";
  return { path, status: res.status, html, cookie, handle, verifier, clientId, csp };
}

type Consent = Awaited<ReturnType<typeof openConsent>>;

function submitConsent(env: McpEnv, consent: Consent, fields: Record<string, string>): Promise<Response> {
  return call(env, consent.path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: consent.cookie },
    body: new URLSearchParams({ handle: consent.handle, ...fields }),
  });
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  scope?: string;
  error?: string;
}

async function requestToken(env: McpEnv, params: Record<string, string>): Promise<{ status: number; body: TokenResponse }> {
  const metadata = (await (await call(env, "/.well-known/oauth-authorization-server")).json()) as { token_endpoint: string };
  const res = await call(env, new URL(metadata.token_endpoint).pathname, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  return { status: res.status, body: (await res.json()) as TokenResponse };
}

/** 등록부터 토큰까지 — 승인 화면에서 password를 넣고 허용한다. */
async function authorize(env: McpEnv, password: string) {
  const clientId = await registerClient(env);
  const consent = await openConsent(env, clientId);
  const approved = await submitConsent(env, consent, { password, decision: "approve" });
  expect(approved.status).toBe(302);
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  const { status, body } = await requestToken(env, {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    client_id: clientId,
    code_verifier: consent.verifier,
    resource: `${BASE}/mcp`,
  });
  expect(status).toBe(200);
  return { clientId, accessToken: body.access_token!, refreshToken: body.refresh_token!, scope: body.scope };
}

function refresh(env: McpEnv, clientId: string, refreshToken: string) {
  return requestToken(env, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId });
}

/** 토큰으로 tools/list 한 번 — MCP 요청의 HTTP 응답만 본다. */
function postMcp(env: McpEnv, accessToken?: string): Promise<Response> {
  return call(env, "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

const clients: Client[] = [];

async function connectMcp(env: McpEnv, accessToken: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
    fetch: (input, init) => {
      const request = new Request(input, init);
      return call(env, new URL(request.url).pathname, { method: request.method, headers: request.headers, body: init?.body });
    },
  });
  const client = new Client({ name: "oauth-test", version: "1.0.0" });
  await client.connect(transport);
  clients.push(client);
  return client;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  vi.restoreAllMocks();
});

const ZH: FakeProfile = { id: "zh", name: "중국어 단어", password: "pw-zh", contentType: "zh" };

describe("/mcp 보호", () => {
  it("토큰이 없거나 잘못되면 401과 리소스 메타데이터 위치를 준다", async () => {
    const env = makeEnv(fakeVoca([ZH]).voca);
    for (const token of [undefined, "not-a-token"]) {
      const res = await postMcp(env, token);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
    }
  });
});

describe("승인 화면", () => {
  it("비밀번호가 틀리면 코드 없이 같은 화면을 다시 보여주고, 맞으면 코드를 준다. handle은 한 번만 쓴다", async () => {
    const env = makeEnv(fakeVoca([ZH]).voca);
    const consent = await openConsent(env, await registerClient(env));
    expect(consent.status).toBe(200);
    expect(consent.html).toContain("Test Client");
    // 폼 제출 뒤 콜백으로 가는 302를 브라우저가 막지 않도록 콜백 출처를 form-action에 허용한다.
    expect(consent.csp).toContain("form-action 'self' http://127.0.0.1:9;");

    const wrong = await submitConsent(env, consent, { password: "nope", decision: "approve" });
    expect(wrong.status).toBe(401);
    const wrongHtml = await wrong.text();
    expect(wrongHtml).toContain("비밀번호가 맞지 않습니다");
    expect(wrongHtml).toContain(`value="${consent.handle}"`);
    expect(wrong.headers.get("content-security-policy")).toBe(consent.csp);

    const right = await submitConsent(env, consent, { password: "pw-zh", decision: "approve" });
    expect(right.status).toBe(302);
    const location = new URL(right.headers.get("location")!);
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
    expect(location.searchParams.get("code")).toBeTruthy();
    expect(location.searchParams.get("state")).toBe("state-1");

    const reused = await submitConsent(env, consent, { password: "pw-zh", decision: "approve" });
    expect(reused.status).toBe(400);
  });

  it("거부하면 access_denied로 돌려보낸다", async () => {
    const env = makeEnv(fakeVoca([ZH]).voca);
    const consent = await openConsent(env, await registerClient(env));
    const denied = await submitConsent(env, consent, { decision: "deny" });
    expect(denied.status).toBe(302);
    expect(new URL(denied.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  });
});

describe("formActionSources", () => {
  it("콜백 출처를 허용하고, 사용자 지정 스킴은 스킴으로, 없거나 잘못된 값이면 'self'만", () => {
    expect(formActionSources("http://localhost:54321/callback?x=1")).toBe("'self' http://localhost:54321");
    expect(formActionSources("https://claude.ai/api/mcp/auth_callback")).toBe("'self' https://claude.ai");
    expect(formActionSources("cursor://anysphere.cursor-retrieval/oauth/callback")).toBe("'self' cursor:");
    expect(formActionSources(undefined)).toBe("'self'");
    expect(formActionSources("not a url; script-src *")).toBe("'self'");
  });
});

describe("연결된 프로필로 도구 호출", () => {
  it("승인한 프로필과 증표로 VocaInternal을 부르고, 갱신한 토큰도 쓸 수 있다", async () => {
    const fake = fakeVoca([ZH, { id: "en", name: "영어 단어", password: "pw-en", contentType: "generic" }]);
    const env = makeEnv(fake.voca);
    const { clientId, accessToken, refreshToken, scope } = await authorize(env, "pw-zh");
    expect(scope).toContain("voca:write");

    const client = await connectMcp(env, accessToken);
    const result = await client.callTool({ name: "get_vocabulary_context", arguments: {} });
    expect(result.structuredContent).toMatchObject({ profileName: "중국어 단어", contentType: "zh" });
    expect(fake.contextCalls).toEqual([{ profileId: "zh", credentialTag: "zh|pw-zh" }]);

    const refreshed = await refresh(env, clientId, refreshToken);
    expect(refreshed.status).toBe(200);
    expect((await postMcp(env, refreshed.body.access_token)).status).toBe(200);
  });

  it("프로필 ID에 ':'가 있어도 승인과 호출이 된다", async () => {
    const fake = fakeVoca([{ id: "en:personal", name: "영어 단어", password: "pw-en", contentType: "generic" }]);
    const env = makeEnv(fake.voca);
    const { accessToken } = await authorize(env, "pw-en");
    const client = await connectMcp(env, accessToken);
    const result = await client.callTool({ name: "get_vocabulary_context", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(fake.contextCalls).toEqual([{ profileId: "en:personal", credentialTag: "en:personal|pw-en" }]);
  });
});

describe("비밀번호 변경", () => {
  it("승인 뒤 비밀번호가 바뀌면 액세스 토큰은 401, 갱신은 invalid_grant로 끊기고 grant가 지워진다", async () => {
    const profile = { ...ZH };
    const env = makeEnv(fakeVoca([profile]).voca);
    const { clientId, accessToken, refreshToken } = await authorize(env, "pw-zh");
    expect((await postMcp(env, accessToken)).status).toBe(200);

    profile.password = "pw-zh-2";
    const rejected = await postMcp(env, accessToken);
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get("www-authenticate")).toContain('error="invalid_token"');

    const refreshed = await refresh(env, clientId, refreshToken);
    expect(refreshed.status).toBe(400);
    expect(refreshed.body.error).toBe("invalid_grant");

    // 비밀번호를 되돌려도 지워진 grant는 살아나지 않는다 — 다시 승인해야 한다.
    profile.password = "pw-zh";
    expect((await refresh(env, clientId, refreshToken)).body.error).toBe("invalid_grant");
    profile.password = "pw-zh-2";
    const again = await authorize(env, "pw-zh-2");
    expect((await postMcp(env, again.accessToken)).status).toBe(200);
  });

  it("내부 서비스에 닿지 않으면 연결을 끊지 않고 503으로 답한다", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { voca } = fakeVoca([ZH]);
    const env = makeEnv(voca);
    const { clientId, accessToken, refreshToken } = await authorize(env, "pw-zh");

    const verifyGrant = voca.verifyGrant;
    voca.verifyGrant = async () => { throw new Error("service binding down"); };
    const unavailable = await postMcp(env, accessToken);
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("retry-after")).toBe("30");
    expect((await refresh(env, clientId, refreshToken)).status).toBe(503);

    voca.verifyGrant = verifyGrant;
    expect((await refresh(env, clientId, refreshToken)).status).toBe(200);
  });
});
