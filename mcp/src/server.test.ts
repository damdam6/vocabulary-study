/**
 * 도구를 실제 MCP 클라이언트로 부른다 — Worker 진입점과 같은 createMcpHandler를 거치므로
 * 프로토콜 직렬화, 입력·출력 스키마 검증까지 함께 확인한다. VocaInternal은 메모리 대역.
 */

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "agents/mcp/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RegistrationWord } from "../../shared/registration.ts";
import type { StudyMode } from "../../shared/studyModes.ts";
import type { InternalResult, InternalTab, TabSettingsChange, VocaGrant, VocaInternalApi, VocaRegisterResult } from "../../shared/vocaInternal.ts";
import type { AuthProps } from "./env.ts";
import { createVocaServer } from "./server.ts";

const ZH: AuthProps = { profileId: "zh", profileName: "중국어 단어", contentType: "zh", credentialTag: "tag-zh" };
const EN: AuthProps = { profileId: "en", profileName: "영어 단어", contentType: "generic", credentialTag: "tag-en" };

interface FakeOptions {
  modes: StudyMode[];
  disabled: boolean;
}

/**
 * 탭별 표제어 목록과 옵션을 들고 등록 API의 건너뛰기 규칙과 탭 옵션 저장만 흉내 낸다.
 * options에 없는 탭은 프로필 기본값(뜻 보기·쓰기, 표시)으로 본다.
 */
function fakeVoca(tabs: Record<string, string[]>, options: Record<string, FakeOptions> = {}) {
  const grants: VocaGrant[] = [];
  const registerCalls: { tab: string; words: RegistrationWord[] }[] = [];
  const settingsCalls: { tab: string; change: TabSettingsChange }[] = [];
  const optionsOf = (name: string): FakeOptions => (options[name] ??= { modes: ["m1", "m2"], disabled: false });
  const tabOf = (name: string): InternalTab => ({ name, ...optionsOf(name) });
  const voca: VocaInternalApi = {
    authenticate: async () => null,
    verifyGrant: async () => true,
    getContext: async (grant) => {
      grants.push(grant);
      return {
        ok: true,
        profile: grant.profileId === "zh" ? { id: "zh", name: ZH.profileName, contentType: "zh" } : { id: "en", name: EN.profileName, contentType: "generic" },
        tabs: Object.keys(tabs).map(tabOf),
      };
    },
    createTab: async (_grant, name) => {
      const trimmed = name.trim();
      if (tabs[trimmed]) return { ok: true, name: trimmed, created: false };
      tabs[trimmed] = [];
      return { ok: true, name: trimmed, created: true };
    },
    updateTabSettings: async (_grant, tab, change) => {
      settingsCalls.push({ tab, change });
      if (!tabs[tab]) return { ok: false, code: "tab_not_found", error: "없음" };
      if (change.name !== undefined && change.name !== tab && tabs[change.name]) {
        return { ok: false, code: "conflict", error: "같은 이름의 탭이 이미 있습니다." };
      }
      const current = optionsOf(tab);
      const next = { modes: change.modes ?? current.modes, disabled: change.disabled ?? current.disabled };
      const name = change.name ?? tab;
      if (name !== tab) {
        tabs[name] = tabs[tab];
        delete tabs[tab];
        delete options[tab];
      }
      options[name] = next;
      return { ok: true, tab: { name, ...next } };
    },
    registerWords: async (_grant, tab, words): Promise<InternalResult<VocaRegisterResult>> => {
      registerCalls.push({ tab, words });
      const existing = tabs[tab];
      if (!existing) return { ok: false, code: "tab_not_found", error: "존재하지 않는 탭입니다." };
      const added = words.filter((w) => !existing.includes(w.hanzi));
      const skipped = words.filter((w) => existing.includes(w.hanzi)).map((w) => w.hanzi);
      existing.push(...added.map((w) => w.hanzi));
      return { ok: true, tab, added, skipped };
    },
  };
  return { voca, grants, registerCalls, settingsCalls };
}

const clients: Client[] = [];

async function connect(voca: VocaInternalApi, props: AuthProps): Promise<Client> {
  const handler = createMcpHandler(() => createVocaServer(voca, props), { route: "/mcp" });
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
    // Node의 fetch는 Host 헤더를 채우지 않는다 — workerd처럼 넣어 핸들러의 Host 검사를 통과시킨다.
    fetch: (input, init) => {
      const request = new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set("host", new URL(request.url).host);
      return handler(new Request(request, { headers }), {}, ctx);
    },
  });
  const client = new Client({ name: "voca-test", version: "1.0.0" });
  await client.connect(transport);
  clients.push(client);
  return client;
}

function textOf(result: { content?: unknown }): string {
  const content = result.content as { type: string; text?: string }[];
  return content.map((block) => block.text ?? "").join("\n");
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  vi.restoreAllMocks();
});

describe("tools/list", () => {
  it("zh 프로필은 hanzi/pinyin/meaning과 병음 확인 플래그를 받는다", async () => {
    const client = await connect(fakeVoca({}).voca, ZH);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["create_tab", "get_vocabulary_context", "register_words", "update_tab_settings"]);
    const register = tools.find((tool) => tool.name === "register_words")!;
    const schema = register.inputSchema as { properties: Record<string, { items?: { properties: Record<string, unknown> }; maxItems?: number }> };
    expect(Object.keys(schema.properties).sort()).toEqual(["acceptPinyinWarnings", "tab", "words"]);
    expect(Object.keys(schema.properties.words.items!.properties).sort()).toEqual(["hanzi", "meaning", "pinyin"]);
    expect(schema.properties.words.maxItems).toBe(240);
    expect(register.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  });

  it("generic 프로필은 term/note/meaning만 받는다", async () => {
    const client = await connect(fakeVoca({}).voca, EN);
    const { tools } = await client.listTools();
    const schema = tools.find((tool) => tool.name === "register_words")!.inputSchema as {
      properties: Record<string, { items?: { properties: Record<string, unknown>; required?: string[] } }>;
    };
    expect(Object.keys(schema.properties).sort()).toEqual(["tab", "words"]);
    expect(Object.keys(schema.properties.words.items!.properties).sort()).toEqual(["meaning", "note", "term"]);
    expect(schema.properties.words.items!.required?.sort()).toEqual(["meaning", "term"]);
  });
});

describe("get_vocabulary_context", () => {
  it("프로필과 탭 목록을 옵션과 함께 구조화해서 돌려준다", async () => {
    const client = await connect(fakeVoca({ 공항: [], 호텔: [] }, { 호텔: { modes: ["m1"], disabled: true } }).voca, EN);
    const result = await client.callTool({ name: "get_vocabulary_context", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      profileName: "영어 단어",
      contentType: "generic",
      tabs: [
        { name: "공항", studyModes: ["meaning", "writing"], visible: true },
        { name: "호텔", studyModes: ["meaning"], visible: false },
      ],
      maxWordsPerCall: 240,
    });
    expect(textOf(result)).toBe("프로필 \"영어 단어\" (generic). 탭: 공항(뜻 보기·쓰기), 호텔(뜻 보기, 숨김)");
  });

  it("내부 RPC에는 grant의 프로필 ID와 비밀번호 증표만 넘긴다", async () => {
    const fake = fakeVoca({});
    const client = await connect(fake.voca, EN);
    await client.callTool({ name: "get_vocabulary_context", arguments: {} });
    expect(fake.grants).toEqual([{ profileId: "en", credentialTag: "tag-en" }]);
  });

  it("비밀번호가 바뀌어 끊긴 연결은 다시 연결하라고 안내한다", async () => {
    const { voca } = fakeVoca({});
    voca.getContext = async () => ({ ok: false, code: "grant_revoked", error: "이 연결은 더 이상 쓸 수 없습니다. MCP 클라이언트에서 다시 연결하세요." });
    const client = await connect(voca, EN);
    const result = await client.callTool({ name: "get_vocabulary_context", arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("다시 연결하세요");
  });

  it("시트 오류는 내부 메시지 없이 다시 시도 안내로 바꾼다", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { voca } = fakeVoca({});
    voca.getContext = async () => { throw new Error("Sheets 503 sheet-secret-id"); };
    const client = await connect(voca, EN);
    const result = await client.callTool({ name: "get_vocabulary_context", arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("단어장 시트에 접근하지 못했습니다. 잠시 후 다시 시도하세요.");
  });
});

describe("create_tab", () => {
  it("새 탭은 created: true, 있는 탭은 created: false", async () => {
    const { voca, settingsCalls } = fakeVoca({ 공항: [] });
    const client = await connect(voca, EN);
    const created = await client.callTool({ name: "create_tab", arguments: { name: "호텔" } });
    expect(created.structuredContent).toEqual({ name: "호텔", created: true });
    const existing = await client.callTool({ name: "create_tab", arguments: { name: "공항" } });
    expect(existing.structuredContent).toEqual({ name: "공항", created: false });
    expect(settingsCalls).toHaveLength(0);
  });

  it("옵션을 주면 새 탭에 바로 저장한다", async () => {
    const { voca, settingsCalls } = fakeVoca({});
    const client = await connect(voca, EN);
    const result = await client.callTool({ name: "create_tab", arguments: { name: "호텔", studyModes: ["writing"], visible: false } });
    expect(settingsCalls).toEqual([{ tab: "호텔", change: { modes: ["m2"], disabled: true } }]);
    expect(result.structuredContent).toEqual({ name: "호텔", created: true, tab: { name: "호텔", studyModes: ["writing"], visible: false } });
    expect(textOf(result)).toBe("\"호텔\" 탭을 만들었습니다. 옵션: 호텔(쓰기, 숨김)");
  });

  it("이미 있는 탭의 옵션은 바꾸지 않고 update_tab_settings를 안내한다", async () => {
    const { voca, settingsCalls } = fakeVoca({ 공항: [] });
    const client = await connect(voca, EN);
    const result = await client.callTool({ name: "create_tab", arguments: { name: "공항", visible: false } });
    expect(result.structuredContent).toEqual({ name: "공항", created: false });
    expect(textOf(result)).toContain("update_tab_settings");
    expect(settingsCalls).toHaveLength(0);
  });
});

describe("update_tab_settings", () => {
  it("준 옵션만 내부 표현(m1/m2, disabled)으로 바꿔 보낸다", async () => {
    const { voca, settingsCalls } = fakeVoca({ 공항: [] });
    const client = await connect(voca, EN);
    const result = await client.callTool({ name: "update_tab_settings", arguments: { tab: "공항", studyModes: ["writing", "meaning"] } });
    expect(result.structuredContent).toEqual({ tab: { name: "공항", studyModes: ["meaning", "writing"], visible: true } });
    // 중복은 한 번으로 줄인다 — 내부 검증(isStudyModes)은 중복을 거절한다.
    await client.callTool({ name: "update_tab_settings", arguments: { tab: "공항", studyModes: ["writing", "writing"] } });
    expect(settingsCalls).toEqual([
      { tab: "공항", change: { modes: ["m1", "m2"] } },
      { tab: "공항", change: { modes: ["m2"] } },
    ]);
  });

  it("숨기기와 이름 변경을 함께 한다", async () => {
    const { voca } = fakeVoca({ 공항: ["gate"] });
    const client = await connect(voca, EN);
    const result = await client.callTool({ name: "update_tab_settings", arguments: { tab: "공항", visible: false, newName: "공항 영어" } });
    expect(result.structuredContent).toEqual({ tab: { name: "공항 영어", studyModes: ["meaning", "writing"], visible: false } });
    expect(textOf(result)).toBe("탭 옵션을 저장했습니다: 공항 영어(뜻 보기·쓰기, 숨김)");
  });

  it("바꿀 옵션이 없으면 내부 호출 없이 실패한다", async () => {
    const { voca, settingsCalls } = fakeVoca({ 공항: [] });
    const client = await connect(voca, EN);
    const result = await client.callTool({ name: "update_tab_settings", arguments: { tab: "공항" } });
    expect(result.isError).toBe(true);
    expect(settingsCalls).toHaveLength(0);
  });

  it("출제 유형을 비우는 요청은 스키마 단계에서 거절한다", async () => {
    const { voca, settingsCalls } = fakeVoca({ 공항: [] });
    const client = await connect(voca, EN);
    const result = await client.callTool({ name: "update_tab_settings", arguments: { tab: "공항", studyModes: [] } }).catch((error: Error) => error);
    if (!(result instanceof Error)) expect(result.isError).toBe(true);
    expect(settingsCalls).toHaveLength(0);
  });

  it("없는 탭과 이름 충돌은 그대로 알린다", async () => {
    const client = await connect(fakeVoca({ 공항: [], 호텔: [] }).voca, EN);
    const missing = await client.callTool({ name: "update_tab_settings", arguments: { tab: "기차", visible: false } });
    expect(textOf(missing)).toContain("get_vocabulary_context");
    const clash = await client.callTool({ name: "update_tab_settings", arguments: { tab: "공항", newName: "호텔" } });
    expect(clash.isError).toBe(true);
    expect(textOf(clash)).toBe("같은 이름의 탭이 이미 있습니다.");
  });
});

describe("register_words — generic", () => {
  it("term/note/meaning을 운반자로 옮기고, 생략한 note는 빈 문자열로 보낸다", async () => {
    const { voca, registerCalls } = fakeVoca({ 공항: ["baggage claim"] });
    const client = await connect(voca, EN);
    const result = await client.callTool({
      name: "register_words",
      arguments: {
        tab: "공항",
        words: [
          { term: "boarding pass", note: "명사", meaning: "탑승권" },
          { term: "baggage claim", meaning: "수하물 찾는 곳" },
        ],
      },
    });
    expect(registerCalls).toEqual([{
      tab: "공항",
      words: [
        { hanzi: "boarding pass", pinyin: "명사", meaning: "탑승권" },
        { hanzi: "baggage claim", pinyin: "", meaning: "수하물 찾는 곳" },
      ],
    }]);
    expect(result.structuredContent).toEqual({
      status: "registered",
      tab: "공항",
      added: ["boarding pass"],
      skipped: ["baggage claim"],
      warnings: [],
    });
    expect(textOf(result)).toBe("공항 탭에 1개 추가. 기존 단어 1개 건너뜀(baggage claim).");
  });

  it("같은 입력을 다시 보내면 전부 건너뛴다", async () => {
    const client = await connect(fakeVoca({ 공항: [] }).voca, EN);
    const args = { tab: "공항", words: [{ term: "gate", meaning: "탑승구" }] };
    await client.callTool({ name: "register_words", arguments: args });
    const again = await client.callTool({ name: "register_words", arguments: args });
    expect(again.structuredContent).toMatchObject({ added: [], skipped: ["gate"] });
    expect(textOf(again)).toBe("공항 탭에 새로 추가된 단어 없음. 기존 단어 1개 건너뜀(gate).");
  });

  it("행 오류가 있으면 아무것도 쓰지 않고 행 번호와 사유를 돌려준다", async () => {
    const { voca, registerCalls } = fakeVoca({ 공항: [] });
    const client = await connect(voca, EN);
    const result = await client.callTool({
      name: "register_words",
      arguments: {
        tab: "공항",
        words: [
          { term: "gate", meaning: "탑승구" },
          { term: "lounge", meaning: " " },
          { term: "gate", meaning: "게이트" },
        ],
      },
    });
    expect(result.isError).toBe(true);
    expect(registerCalls).toHaveLength(0);
    const message = textOf(result);
    expect(message).toContain('1번째 "gate": 입력 내에 중복된 표제어입니다');
    expect(message).toContain('2번째 "lounge": 뜻이 비어 있습니다');
    expect(message).toContain('3번째 "gate": 입력 내에 중복된 표제어입니다');
  });

  it("없는 탭이면 create_tab 안내와 함께 실패한다", async () => {
    const client = await connect(fakeVoca({ 공항: [] }).voca, EN);
    const result = await client.callTool({ name: "register_words", arguments: { tab: "호텔", words: [{ term: "lobby", meaning: "로비" }] } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("create_tab");
  });

  it("241개는 스키마 단계에서 거절한다", async () => {
    const { voca, registerCalls } = fakeVoca({ 공항: [] });
    const client = await connect(voca, EN);
    const words = Array.from({ length: 241 }, (_, i) => ({ term: `w${i}`, meaning: "뜻" }));
    const result = await client.callTool({ name: "register_words", arguments: { tab: "공항", words } }).catch((error: Error) => error);
    if (result instanceof Error) {
      expect(result.message).toMatch(/240|too_big|Too big/i);
    } else {
      expect(result.isError).toBe(true);
    }
    expect(registerCalls).toHaveLength(0);
  });

  it("쓰기 응답이 끊기면 재호출이 안전하다고 안내한다", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { voca } = fakeVoca({ 공항: [] });
    voca.registerWords = async () => { throw new Error("network lost"); };
    const client = await connect(voca, EN);
    const result = await client.callTool({ name: "register_words", arguments: { tab: "공항", words: [{ term: "gate", meaning: "탑승구" }] } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("다시 호출하면 이미 들어간 단어는 건너뛰므로 안전합니다");
  });
});

describe("register_words — zh 병음 검토", () => {
  it("형식이 틀린 병음은 행별 사유로 막는다", async () => {
    const { voca, registerCalls } = fakeVoca({ HSK: [] });
    const client = await connect(voca, ZH);
    const result = await client.callTool({
      name: "register_words",
      arguments: { tab: "HSK", words: [{ hanzi: "经济", pinyin: "jingji", meaning: "경제" }] },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("경성은 허용되지 않습니다");
    expect(registerCalls).toHaveLength(0);
  });

  it.each([
    { hanzi: "妈妈", pinyin: "māma", meaning: "엄마" },
    { hanzi: "不对", pinyin: "bú duì", meaning: "틀리다" },
  ])("확인 플래그가 있어도 경성·변조를 저장하지 않는다: $pinyin", async (word) => {
    const { voca, registerCalls } = fakeVoca({ HSK: [] });
    const client = await connect(voca, ZH);
    const result = await client.callTool({
      name: "register_words",
      arguments: { tab: "HSK", words: [word], acceptPinyinWarnings: true },
    });
    expect(result.isError).toBe(true);
    expect(registerCalls).toHaveLength(0);
  });

  it("사전 발음과 다른 병음은 쓰지 않고 needs_review로 돌려준다", async () => {
    const { voca, registerCalls } = fakeVoca({ HSK: [] });
    const client = await connect(voca, ZH);
    const words = [
      { hanzi: "今天", pinyin: "jīntiān", meaning: "오늘" },
      { hanzi: "天气", pinyin: "jīntiān", meaning: "날씨" },
    ];
    const result = await client.callTool({ name: "register_words", arguments: { tab: "HSK", words } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: "needs_review", added: [], warnings: [{ row: 2, headword: "天气" }] });
    expect((result.structuredContent as { warnings: unknown[] }).warnings).toHaveLength(1);
    expect(registerCalls).toHaveLength(0);

    const confirmed = await client.callTool({ name: "register_words", arguments: { tab: "HSK", words, acceptPinyinWarnings: true } });
    expect(confirmed.structuredContent).toMatchObject({ status: "registered", added: ["今天", "天气"], warnings: [{ row: 2 }] });
    expect(registerCalls).toHaveLength(1);
  });

  it("다음자라 자동 확인하지 못한 병음은 막지 않고, 저장 값은 NFC·trim으로 정규화한다", async () => {
    const { voca, registerCalls } = fakeVoca({ HSK: [] });
    const client = await connect(voca, ZH);
    const result = await client.callTool({
      name: "register_words",
      arguments: { tab: "HSK", words: [{ hanzi: " 经济 ", pinyin: "jīngjì", meaning: " 경제 " }] },
    });
    // 济는 jǐ/jì 두 발음이 있어 "확인하지 못함"으로 분류되지만 등록은 진행한다.
    expect(result.structuredContent).toMatchObject({ status: "registered", added: ["经济"], warnings: [] });
    expect(registerCalls[0].words).toEqual([{ hanzi: "经济", pinyin: "jīngjì", meaning: "경제" }]);
  });
});
