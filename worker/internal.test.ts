import { afterEach, describe, expect, it, vi } from "vitest";

// 실제 RSA 서명 없이 시트 호출을 흉내 내기 위해 토큰 발급을 모킹한다.
vi.mock("./lib/google-auth.ts", () => ({ getAccessToken: async () => "test-token" }));

import type { VocaGrant } from "../shared/vocaInternal.ts";
import worker from "./index.ts";
import { VocaInternal } from "./internal.ts";
import { makeEnv, makeRequest } from "./test-utils.ts";

const PROFILES = [
  { id: "zh", name: "중국어 단어", password: "zh-pass", sheetId: "sheet-zh", modes: ["m1", "m2"], contentType: "zh" },
  { id: "en", name: "영어 단어", password: "en-pass", sheetId: "sheet-en", modes: ["m1"], contentType: "generic" },
];

interface Sheet {
  id: number;
  title: string;
  rows: string[][];
}

const SECRET = "test-mcp-grant-secret-0123456789abcdef";

/**
 * Sheets API v4를 메모리 상의 스프레드시트(시트 ID별 탭 목록)로 흉내 낸다. 등록·탭 설정 경로가
 * 쓰는 호출만 다룬다. 읽기(메타데이터·A2:A·A:B)는 요청 시점 값을 돌려주되 지연을 넣어, 직렬화가
 * 없다면 겹친 요청들의 읽기가 모두 쓰기보다 먼저 끝나도록 만든다. 실제 API처럼 같은 이름의 탭은
 * 다시 만들지 못한다.
 */
function stubSheets(spreadsheets: Record<string, Sheet[]>, readDelayMs = 0) {
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input.toString());
    const method = init?.method ?? "GET";
    const spreadsheetId = url.pathname.split("/spreadsheets/")[1].split("/")[0].split(":")[0];
    const sheets = spreadsheets[spreadsheetId];
    if (!sheets) return new Response("not found", { status: 404 });

    const delay = () => (readDelayMs ? new Promise((resolve) => setTimeout(resolve, readDelayMs)) : undefined);
    if (method === "GET" && url.searchParams.has("fields")) {
      const body = { sheets: sheets.map((s) => ({ properties: { sheetId: s.id, title: s.title } })) };
      await delay();
      return Response.json(body);
    }
    if (method === "GET" && url.pathname.endsWith("/values:batchGet")) {
      const valueRanges = url.searchParams.getAll("ranges").map((ref) => {
        const { sheet, range } = locate(sheets, ref);
        return { values: sheet ? read(sheet, range) : [] };
      });
      return Response.json({ valueRanges });
    }
    if (method === "POST" && url.pathname.endsWith(":batchUpdate")) {
      const body = JSON.parse(init?.body as string) as {
        requests: {
          addSheet?: { properties: { sheetId?: number; title: string; index?: number } };
          updateSheetProperties?: { properties: { sheetId: number; title?: string } };
        }[];
      };
      for (const req of body.requests) {
        if (req.addSheet) {
          const { sheetId: id = 1000 + sheets.length, title, index } = req.addSheet.properties;
          if (sheets.some((s) => s.title === title)) {
            return Response.json({ error: { message: `A sheet with the name "${title}" already exists.` } }, { status: 400 });
          }
          const sheet = { id, title, rows: [] };
          if (index === 0) sheets.unshift(sheet);
          else sheets.push(sheet);
        }
        if (req.updateSheetProperties?.properties.title) {
          const sheet = sheets.find((s) => s.id === req.updateSheetProperties!.properties.sheetId);
          if (sheet) sheet.title = req.updateSheetProperties.properties.title;
        }
      }
      return Response.json({});
    }

    const appending = url.pathname.endsWith(":append");
    const { sheet, range } = locate(sheets, decodeURIComponent(url.pathname.split("/values/")[1]).replace(/:append$/, ""));
    if (!sheet) return new Response("no tab", { status: 400 });

    if (method === "GET" && ["1:1", "A2:A", "A:B"].includes(range)) {
      const values = read(sheet, range);
      if (range !== "1:1") await delay();
      return Response.json({ values });
    }
    if (method === "POST" && appending) {
      sheet.rows.push(...(JSON.parse(init?.body as string) as { values: string[][] }).values);
      return Response.json({});
    }
    if (method === "PUT") {
      const values = (JSON.parse(init?.body as string) as { values: string[][] }).values;
      if (range === "A1") {
        sheet.rows[0] = values[0];
        return Response.json({});
      }
      const match = range.match(/^A(\d+):[BC](\d+)$/);
      if (match) {
        values.forEach((value, i) => { sheet.rows[Number(match[1]) - 1 + i] = value; });
        return Response.json({});
      }
      const cell = range.match(/^B(\d+)$/);
      if (cell) {
        const row = (sheet.rows[Number(cell[1]) - 1] ??= []);
        row[1] = values[0][0];
        return Response.json({});
      }
    }
    throw new Error(`unhandled mock request: ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** `'탭'!범위` 참조를 탭과 범위로. */
function locate(sheets: Sheet[], ref: string): { sheet: Sheet | undefined; range: string } {
  const bang = ref.lastIndexOf("!");
  const title = ref.slice(1, bang - 1).replaceAll("''", "'");
  return { sheet: sheets.find((s) => s.title === title), range: ref.slice(bang + 1) };
}

/** 요청 시점의 사본 — 응답을 지연하는 동안 들어온 쓰기가 섞이지 않게. */
function read(sheet: Sheet, range: string): string[][] {
  if (range === "1:1") return sheet.rows[0] ? [[...sheet.rows[0]]] : [];
  if (range === "A2:A") return sheet.rows.slice(1).map((r) => (r[0] ? [r[0]] : []));
  if (range === "A:B") return sheet.rows.map((r) => r.slice(0, 2));
  throw new Error(`unhandled mock range: ${range}`);
}

function makeTestEnv(vars: Record<string, unknown> = {}) {
  return makeEnv({ PROFILES: JSON.stringify(PROFILES), MCP_GRANT_SECRET: SECRET, ...vars });
}

function makeInternal(env = makeTestEnv()) {
  return new VocaInternal({} as ExecutionContext, env);
}

/** 승인 화면과 같은 경로(authenticate)로 grant를 받는다. */
async function signIn(internal: VocaInternal, password: string): Promise<VocaGrant> {
  const profile = await internal.authenticate(password);
  if (!profile) throw new Error(`no profile for ${password}`);
  return { profileId: profile.id, credentialTag: profile.credentialTag };
}

/** 새 VocaInternal과 그 프로필의 grant. */
async function connect(password: string, env = makeTestEnv()) {
  const internal = makeInternal(env);
  return { internal, grant: await signIn(internal, password) };
}

const HEADER = ["한자", "병음", "뜻", "모드1", "모드2", "복습"];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("VocaInternal.authenticate", () => {
  it("비밀번호에 맞는 프로필의 공개 필드와 비밀번호 증표를 돌려준다", async () => {
    const internal = makeInternal();
    const en = await internal.authenticate("en-pass");
    expect(en).toEqual({ id: "en", name: "영어 단어", contentType: "generic", credentialTag: expect.stringMatching(/^[\w-]{43}$/) });
    expect(await internal.authenticate("zh-pass")).toMatchObject({ id: "zh", name: "중국어 단어", contentType: "zh" });
    // 증표는 비밀번호 자체를 담지 않는다.
    expect(JSON.stringify(en)).not.toContain("en-pass");
  });

  it("틀리거나 빈 비밀번호는 null", async () => {
    const internal = makeInternal();
    expect(await internal.authenticate("nope")).toBeNull();
    expect(await internal.authenticate("")).toBeNull();
  });

  it("MCP_GRANT_SECRET이 없으면 증표 없이 승인하지 않고 실패한다", async () => {
    const internal = makeInternal(makeTestEnv({ MCP_GRANT_SECRET: undefined }));
    await expect(internal.authenticate("en-pass")).rejects.toThrow("MCP_GRANT_SECRET");
  });
});

describe("grant 확인", () => {
  it("승인 때 받은 grant는 유효하다", async () => {
    const { internal, grant } = await connect("en-pass");
    expect(await internal.verifyGrant(grant)).toBe(true);
  });

  it("다른 프로필의 증표, 위조한 증표, 없는 프로필은 시트에 닿지 않고 grant_revoked", async () => {
    const fetchMock = stubSheets({});
    const internal = makeInternal();
    const zh = await signIn(internal, "zh-pass");
    const forged: VocaGrant[] = [
      { profileId: "en", credentialTag: zh.credentialTag },
      { profileId: "en", credentialTag: "A".repeat(43) },
      { profileId: "en", credentialTag: "" },
      { profileId: "deleted", credentialTag: zh.credentialTag },
    ];
    for (const grant of forged) {
      expect(await internal.verifyGrant(grant)).toBe(false);
      expect(await internal.getContext(grant)).toMatchObject({ ok: false, code: "grant_revoked" });
      expect(await internal.registerWords(grant, "공항", [{ hanzi: "gate", pinyin: "", meaning: "탑승구" }]))
        .toMatchObject({ ok: false, code: "grant_revoked" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("MCP_GRANT_SECRET을 바꾸면 기존 grant가 모두 끊긴다", async () => {
    const { grant } = await connect("en-pass");
    const rotated = makeInternal(makeTestEnv({ MCP_GRANT_SECRET: `${SECRET}-rotated` }));
    expect(await rotated.verifyGrant(grant)).toBe(false);
  });

  it("승인 뒤 프로필 비밀번호가 바뀌면 같은 grant로는 아무것도 하지 못한다", async () => {
    const { grant } = await connect("en-pass");
    // getProfiles는 isolate 수명 동안 PROFILES를 캐시하므로, 비밀번호를 바꾼 배포를 새 모듈로 흉내 낸다.
    vi.resetModules();
    const { VocaInternal: Redeployed } = await import("./internal.ts");
    const changed = PROFILES.map((profile) => (profile.id === "en" ? { ...profile, password: "en-pass-2" } : profile));
    const redeployed = new Redeployed({} as ExecutionContext, makeTestEnv({ PROFILES: JSON.stringify(changed) }));
    const fetchMock = stubSheets({});
    expect(await redeployed.verifyGrant(grant)).toBe(false);
    expect(await redeployed.getContext(grant)).toMatchObject({ ok: false, code: "grant_revoked" });
    expect(fetchMock).not.toHaveBeenCalled();
    // 새 비밀번호로 다시 승인하면 된다.
    expect(await redeployed.verifyGrant(await signIn(redeployed as VocaInternal, "en-pass-2"))).toBe(true);
  });
});

describe("VocaInternal.getContext", () => {
  it("학습 탭을 시트 순서로, 출제 유형·숨김 여부와 함께 돌려준다", async () => {
    stubSheets({
      "sheet-en": [
        { id: 1, title: "공항", rows: [] },
        { id: 2, title: "_정보", rows: [] },
        { id: 3, title: "호텔", rows: [] },
      ],
    });
    const { internal, grant } = await connect("en-pass");
    const result = await internal.getContext(grant);
    expect(result).toEqual({
      ok: true,
      profile: { id: "en", name: "영어 단어", contentType: "generic" },
      // 따로 정하지 않은 탭은 프로필 기본 출제 유형(en: m1)을 따른다.
      tabs: [{ name: "공항", modes: ["m1"], disabled: false }, { name: "호텔", modes: ["m1"], disabled: false }],
    });
  });
});

describe("VocaInternal.createTab", () => {
  it("새 이름이면 만들고, 있는 이름이면 created: false", async () => {
    const sheets = [{ id: 1, title: "공항", rows: [["표제어", "보조 표기", "뜻"]] }];
    stubSheets({ "sheet-en": sheets });
    const { internal, grant } = await connect("en-pass");
    expect(await internal.createTab(grant, " 호텔 ")).toEqual({ ok: true, name: "호텔", created: true });
    expect(await internal.createTab(grant, "공항")).toEqual({ ok: true, name: "공항", created: false });
    expect(sheets.map((s) => s.title)).toEqual(["호텔", "공항"]);
  });

  it("이름 규칙 위반은 invalid_tab", async () => {
    stubSheets({ "sheet-en": [] });
    const { internal, grant } = await connect("en-pass");
    expect(await internal.createTab(grant, "_숨김")).toMatchObject({ ok: false, code: "invalid_tab" });
  });
});

describe("VocaInternal.registerWords", () => {
  it("새 단어만 A~C열에 쓰고 기존 단어는 건너뛴다", async () => {
    const sheet = { id: 1, title: "공항", rows: [["표제어", "보조 표기", "뜻"], ["baggage claim", "", "수하물 찾는 곳", "3"]] };
    stubSheets({ "sheet-en": [sheet] });
    const { internal, grant } = await connect("en-pass");
    const result = await internal.registerWords(grant, "공항", [
      { hanzi: "boarding pass", pinyin: "명사", meaning: "탑승권" },
      { hanzi: "baggage claim", pinyin: "", meaning: "수하물 찾는 곳" },
    ]);
    expect(result).toEqual({
      ok: true,
      tab: "공항",
      added: [{ hanzi: "boarding pass", pinyin: "명사", meaning: "탑승권" }],
      skipped: ["baggage claim"],
    });
    expect(sheet.rows).toEqual([
      ["표제어", "보조 표기", "뜻"],
      ["baggage claim", "", "수하물 찾는 곳", "3"],
      ["boarding pass", "명사", "탑승권"],
    ]);
  });

  it("없는 탭은 만들지 않고 tab_not_found", async () => {
    const sheets = [{ id: 1, title: "공항", rows: [] }];
    stubSheets({ "sheet-en": sheets });
    const { internal, grant } = await connect("en-pass");
    const result = await internal.registerWords(grant, "호텔", [{ hanzi: "lobby", pinyin: "", meaning: "로비" }]);
    expect(result).toMatchObject({ ok: false, code: "tab_not_found" });
    expect(sheets).toHaveLength(1);
  });

  it("프로필 규칙으로 다시 검증한다 — zh 프로필의 성조 없는 병음은 invalid_words", async () => {
    const fetchMock = stubSheets({ "sheet-zh": [{ id: 1, title: "HSK", rows: [HEADER] }] });
    const { internal, grant } = await connect("zh-pass");
    const result = await internal.registerWords(grant, "HSK", [{ hanzi: "经济", pinyin: "jingji", meaning: "경제" }]);
    expect(result).toMatchObject({ ok: false, code: "invalid_words" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("같은 탭에 동시에 들어온 등록은 차례로 실행되어 서로 덮어쓰지 않는다", async () => {
    const sheet = { id: 1, title: "공항", rows: [["표제어", "보조 표기", "뜻"]] };
    stubSheets({ "sheet-en": [sheet] }, 20);
    const { internal, grant } = await connect("en-pass");
    const [first, second] = await Promise.all([
      internal.registerWords(grant, "공항", [{ hanzi: "gate", pinyin: "", meaning: "탑승구" }]),
      internal.registerWords(grant, "공항", [
        { hanzi: "gate", pinyin: "", meaning: "탑승구" },
        { hanzi: "lounge", pinyin: "", meaning: "라운지" },
      ]),
    ]);
    if (!first.ok || !second.ok) throw new Error("registration failed");
    // 큐에 먼저 들어간 쪽이 gate를 쓰고, 나중 쪽은 그 뒤에 A열을 읽어 gate를 기존 단어로 본다.
    expect([...first.skipped, ...second.skipped]).toEqual(["gate"]);
    expect(sheet.rows).toHaveLength(3);
    expect(sheet.rows.slice(1).map((row) => row[0]).sort()).toEqual(["gate", "lounge"]);
  });
});

describe("VocaInternal.updateTabSettings", () => {
  it("출제 유형·표시를 탭 관리 화면과 같은 설정 행으로 저장하고, 다른 탭은 기본값을 유지한다", async () => {
    const sheets = [
      { id: 1, title: "공항", rows: [] },
      { id: 2, title: "호텔", rows: [] },
    ];
    stubSheets({ "sheet-en": sheets });
    const { internal, grant } = await connect("en-pass");
    const result = await internal.updateTabSettings(grant, "호텔", { modes: ["m2"], disabled: true });
    expect(result).toEqual({ ok: true, tab: { name: "호텔", modes: ["m2"], disabled: true } });
    // 설정 탭이 없으면 만들고, 키-값 행을 덧붙인다.
    expect(sheets.map((s) => s.title)).toContain("_정보");

    const context = await internal.getContext(grant);
    expect(context).toMatchObject({
      ok: true,
      tabs: [
        { name: "공항", modes: ["m1"], disabled: false },
        { name: "호텔", modes: ["m2"], disabled: true },
      ],
    });
  });

  it("주지 않은 옵션은 현재 값을 유지한다", async () => {
    stubSheets({ "sheet-en": [{ id: 1, title: "공항", rows: [] }] });
    const { internal, grant } = await connect("en-pass");
    await internal.updateTabSettings(grant, "공항", { disabled: true });
    const result = await internal.updateTabSettings(grant, "공항", { modes: ["m1", "m2"] });
    expect(result).toEqual({ ok: true, tab: { name: "공항", modes: ["m1", "m2"], disabled: true } });
  });

  it("다른 탭의 설정 변경이 동시에 들어와도 둘 다 남는다 — MCP끼리, 웹과 MCP", async () => {
    const sheets = [
      { id: 1, title: "공항", rows: [] },
      { id: 2, title: "호텔", rows: [] },
      { id: 3, title: "식당", rows: [] },
      // _정보가 처음엔 없다 — 직렬화가 없으면 세 저장이 모두 만들려다 둘이 실패한다.
    ];
    const env = makeTestEnv();
    stubSheets({ "sheet-en": sheets }, 20);
    const { internal, grant } = await connect("en-pass", env);
    const webSave = (body: unknown) => worker.fetch(makeRequest("/api/tab-manage",
      { Authorization: "Bearer en-pass", "Content-Type": "application/json" },
      { method: "POST", body: JSON.stringify(body) }), env);

    const [mcpResult, otherMcpResult, webResponse] = await Promise.all([
      internal.updateTabSettings(grant, "공항", { modes: ["m2"] }),
      internal.updateTabSettings(grant, "호텔", { disabled: true }),
      webSave({ action: "save", tabs: [{ id: 3, modes: ["m1", "m2"], disabled: false }] }),
    ]);
    expect(mcpResult).toMatchObject({ ok: true });
    expect(otherMcpResult).toMatchObject({ ok: true });
    expect(webResponse.status).toBe(200);
    expect(sheets.filter((s) => s.title === "_정보")).toHaveLength(1);

    expect(await internal.getContext(grant)).toMatchObject({
      ok: true,
      tabs: [
        { name: "공항", modes: ["m2"], disabled: false },
        { name: "호텔", modes: ["m1"], disabled: true },
        { name: "식당", modes: ["m1", "m2"], disabled: false },
      ],
    });
  });

  // 직렬화가 없으면 — _정보가 없을 땐 셋이 모두 탭을 만들려다 둘이 실패하고, 있을 땐 오류 없이
  // 두 탭 설정이 같은 스냅샷에서 출발해 하나가 지워지며 `문제수`가 고른 첫 빈 행의 탭 설정 행을 덮어쓴다.
  it.each([
    ["_정보가 없을 때", []],
    ["_정보가 비어 있을 때", [{ id: 9, title: "_정보", rows: [] }]],
  ] as [string, Sheet[]][])("웹의 옛 경로(/api/tab-modes, /api/settings)도 같은 큐를 타서 MCP 설정 저장과 겹쳐도 서로 지우지 않는다 — %s", async (_, info) => {
    const sheets: Sheet[] = [
      { id: 1, title: "공항", rows: [] },
      { id: 2, title: "호텔", rows: [] },
      ...info,
    ];
    const env = makeTestEnv();
    stubSheets({ "sheet-en": sheets }, 20);
    const { internal, grant } = await connect("en-pass", env);
    const webPost = (path: string, body: unknown) => worker.fetch(makeRequest(path,
      { Authorization: "Bearer en-pass", "Content-Type": "application/json" },
      { method: "POST", body: JSON.stringify(body) }), env);

    const [mcpResult, tabModesResponse, settingsResponse] = await Promise.all([
      internal.updateTabSettings(grant, "공항", { modes: ["m2"] }),
      webPost("/api/tab-modes", { tabs: [{ id: 2, modes: ["m1", "m2"] }] }),
      webPost("/api/settings", { sessionLimit: 30 }),
    ]);
    expect(mcpResult).toMatchObject({ ok: true });
    expect(tabModesResponse.status).toBe(200);
    expect(settingsResponse.status).toBe(200);

    const infoTabs = sheets.filter((s) => s.title === "_정보");
    expect(infoTabs).toHaveLength(1);
    expect(infoTabs[0].rows.filter((row) => row[0] === "문제수")).toEqual([["문제수", 30]]);
    expect(await internal.getContext(grant)).toMatchObject({
      ok: true,
      tabs: [
        { name: "공항", modes: ["m2"], disabled: false },
        { name: "호텔", modes: ["m1", "m2"], disabled: false },
      ],
    });
  });

  it("이름을 바꾸면 시트 탭 제목이 바뀌고 단어는 그대로다", async () => {
    const sheet = { id: 1, title: "공항", rows: [["표제어", "보조 표기", "뜻"], ["gate", "", "탑승구", "2"]] };
    stubSheets({ "sheet-en": [sheet] });
    const { internal, grant } = await connect("en-pass");
    const result = await internal.updateTabSettings(grant, "공항", { name: " 공항 영어 " });
    expect(result).toEqual({ ok: true, tab: { name: "공항 영어", modes: ["m1"], disabled: false } });
    expect(sheet.title).toBe("공항 영어");
    expect(sheet.rows[1]).toEqual(["gate", "", "탑승구", "2"]);
  });

  it("같은 이름의 탭이 있으면 아무것도 쓰지 않고 conflict", async () => {
    const sheets = [{ id: 1, title: "공항", rows: [] }, { id: 2, title: "호텔", rows: [] }];
    const fetchMock = stubSheets({ "sheet-en": sheets });
    const { internal, grant } = await connect("en-pass");
    const result = await internal.updateTabSettings(grant, "공항", { disabled: true, name: "호텔" });
    expect(result).toMatchObject({ ok: false, code: "conflict" });
    expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
    expect(sheets.map((s) => s.title)).toEqual(["공항", "호텔"]);
  });

  it("잘못된 값은 시트에 닿기 전에 거절한다", async () => {
    const fetchMock = stubSheets({ "sheet-en": [{ id: 1, title: "공항", rows: [] }] });
    const { internal, grant } = await connect("en-pass");
    expect(await internal.updateTabSettings(grant, "공항", { modes: [] })).toMatchObject({ ok: false, code: "invalid_settings" });
    expect(await internal.updateTabSettings(grant, "공항", { name: "_숨김" })).toMatchObject({ ok: false, code: "invalid_tab" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("없는 탭은 tab_not_found", async () => {
    stubSheets({ "sheet-en": [{ id: 1, title: "공항", rows: [] }] });
    const { internal, grant } = await connect("en-pass");
    expect(await internal.updateTabSettings(grant, "기차", { disabled: true })).toMatchObject({ ok: false, code: "tab_not_found" });
  });
});
