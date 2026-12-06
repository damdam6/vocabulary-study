/**
 * MCP 연결(OAuth grant)을 승인 시점의 프로필 비밀번호에 묶는 증표.
 *
 * 증표 = HMAC-SHA-256(MCP_GRANT_SECRET, `${profile.id}\0${profile.password}`)의 base64url.
 * 승인 때 grant props에 넣고(라이브러리가 토큰으로만 풀리게 암호화해 KV에 둔다), 토큰 검증·갱신과
 * 내부 RPC마다 현재 비밀번호로 다시 계산해 대조한다. 그래서 비밀번호를 바꾸거나 프로필을 지우면
 * 그 프로필의 연결이 모두 끊기고, MCP_GRANT_SECRET을 바꾸면 모든 연결이 끊긴다.
 *
 * 키 없는 해시를 쓰지 않는 이유: 토큰을 가진 쪽은 props를 풀 수 있으므로, 키가 없으면 약한
 * 비밀번호를 오프라인으로 맞혀 웹 앱까지 들어올 수 있다. 키는 이 Worker에만 있다.
 */

import type { Profile } from "./profiles.ts";

const MIN_SECRET_LENGTH = 32;
/** SHA-256 서명 32바이트의 패딩 없는 base64url 길이. */
const TAG_LENGTH = 43;

let keyCache: { secret: string; key: Promise<CryptoKey> } | null = null;

/** 설정이 빠졌거나 짧으면 던진다 — 증표 없이 승인하거나 대조를 건너뛰지 않는다. 메시지에 값은 싣지 않는다. */
function hmacKey(env: Env): Promise<CryptoKey> {
  const secret = env.MCP_GRANT_SECRET;
  if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`MCP_GRANT_SECRET이 없거나 ${MIN_SECRET_LENGTH}자보다 짧습니다`);
  }
  if (keyCache?.secret !== secret) {
    const key = crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    keyCache = { secret, key };
  }
  return keyCache.key;
}

function signedMessage(profile: Profile) {
  return new TextEncoder().encode(`${profile.id}\u0000${profile.password}`);
}

export async function credentialTag(env: Env, profile: Profile): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(env), signedMessage(profile));
  return toBase64Url(new Uint8Array(signature));
}

/** 현재 비밀번호로 만든 증표와 같은지. 형식이 틀리면 false. 비교는 subtle.verify가 상수 시간으로 한다. */
export async function verifyCredentialTag(env: Env, profile: Profile, tag: unknown): Promise<boolean> {
  const key = await hmacKey(env);
  if (typeof tag !== "string" || !/^[A-Za-z0-9_-]+$/.test(tag) || tag.length !== TAG_LENGTH) return false;
  return crypto.subtle.verify("HMAC", key, fromBase64Url(tag), signedMessage(profile));
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string) {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
