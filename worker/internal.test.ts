import { afterEach, describe, expect, it, vi } from "vitest";

// 실제 RSA 서명 없이 시트 호출을 흉내 내기 위해 토큰 발급을 모킹한다.
vi.mock("./lib/google-auth.ts", () => ({ getAccessToken: async () => "test-token" }));

import { VocaInternal } from "./internal.ts";
import { makeEnv } from "./test-utils.ts";

const PROFILES = [
  { id: "zh", name: "중국어 단어", password: "zh-pass", sheetId: "sheet-zh", modes: ["m1", "m2"], contentType: "zh" },
  { id: "en", name: "영어 단어", password: "en-pass", sheetId: "sheet-en", modes: ["m1"], contentType: "generic" },
];

interface Sheet {
  id: number;
  title: string;
  rows: string[][];
}

/**
 * Sheets API v4를 메모리 상의 스프레드시트(시트 ID별 탭 목록)로 흉내 낸다. 등록 경로가 쓰는
 * 호출만 다루고, A2:A 읽기에는 지연을 넣어 직렬화가 없다면 두 요청의 읽기가 쓰기보다 먼저
 * 끝나도록 만든다.
 */
function stubSheets(spreadsheets: Record<string, Sheet[]>, readDelayMs = 0) {
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input.toString());
    const method = init?.method ?? "GET";
    const spreadsheetId = url.pathname.split("/spreadsheets/")[1].split("/")[0].split(":")[0];
    const sheets = spreadsheets[spreadsheetId];
    if (!sheets) return new Response("not found", { status: 404 });

    if (method === "GET" && url.searchParams.has("fields")) {
      return Response.json({ sheets: sheets.map((s) => ({ properties: { sheetId: s.id, title: s.title } })) });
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
    const decoded = decodeURIComponent(url.pathname.split("/values/")[1]).replace(/:append$/, "");
    const bang = decoded.lastIndexOf("!");
    const title = decoded.slice(1, bang - 1).replaceAll("''", "'");
    const range = decoded.slice(bang + 1);
    const sheet = sheets.find((s) => s.title === title);
    if (!sheet) return new Response("no tab", { status: 400 });

    if (method === "GET") {
      if (range === "1:1") return Response.json({ values: sheet.rows[0] ? [sheet.rows[0]] : [] });
      if (range === "A2:A") {
        const values = sheet.rows.slice(1).map((r) => (r[0] ? [r[0]] : []));
        if (readDelayMs) await new Promise((resolve) => setTimeout(resolve, readDelayMs));
        return Response.json({ values });
      }
      if (range === "A:B") return Response.json({ values: sheet.rows });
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
      const match = range.match(/^A(\d+):C(\d+)$/);
      if (match) {
        values.forEach((value, i) => { sheet.rows[Number(match[1]) - 1 + i] = value; });
        return Response.json({});
      }
    }
    throw new Error(`unhandled mock request: ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function makeInternal() {
  const env = makeEnv({ PROFILES: JSON.stringify(PROFILES) });
  return new VocaInternal({} as ExecutionContext, env);
}

const HEADER = ["한자", "병음", "뜻", "모드1", "모드2", "복습"];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("VocaInternal.authenticate", () => {
  it("비밀번호에 맞는 프로필의 공개 필드만 돌려준다", async () => {
    const internal = makeInternal();
    expect(await internal.authenticate("en-pass")).toEqual({ id: "en", name: "영어 단어", contentType: "generic" });
    expect(await internal.authenticate("zh-pass")).toEqual({ id: "zh", name: "중국어 단어", contentType: "zh" });
  });

  it("틀리거나 빈 비밀번호는 null", async () => {
    const internal = makeInternal();
    expect(await internal.authenticate("nope")).toBeNull();
    expect(await internal.authenticate("")).toBeNull();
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
    const result = await makeInternal().getContext("en");
    expect(result).toEqual({
      ok: true,
      profile: { id: "en", name: "영어 단어", contentType: "generic" },
      // 따로 정하지 않은 탭은 프로필 기본 출제 유형(en: m1)을 따른다.
      tabs: [{ name: "공항", modes: ["m1"], disabled: false }, { name: "호텔", modes: ["m1"], disabled: false }],
    });
  });

  it("없는 프로필 ID는 시트에 닿지 않고 profile_not_found", async () => {
    const fetchMock = stubSheets({});
    const result = await makeInternal().getContext("deleted");
    expect(result).toMatchObject({ ok: false, code: "profile_not_found" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("VocaInternal.createTab", () => {
  it("새 이름이면 만들고, 있는 이름이면 created: false", async () => {
    const sheets = [{ id: 1, title: "공항", rows: [["표제어", "보조 표기", "뜻"]] }];
    stubSheets({ "sheet-en": sheets });
    const internal = makeInternal();
    expect(await internal.createTab("en", " 호텔 ")).toEqual({ ok: true, name: "호텔", created: true });
    expect(await internal.createTab("en", "공항")).toEqual({ ok: true, name: "공항", created: false });
    expect(sheets.map((s) => s.title)).toEqual(["호텔", "공항"]);
  });

  it("이름 규칙 위반은 invalid_tab", async () => {
    stubSheets({ "sheet-en": [] });
    expect(await makeInternal().createTab("en", "_숨김")).toMatchObject({ ok: false, code: "invalid_tab" });
  });
});

describe("VocaInternal.registerWords", () => {
  it("새 단어만 A~C열에 쓰고 기존 단어는 건너뛴다", async () => {
    const sheet = { id: 1, title: "공항", rows: [["표제어", "보조 표기", "뜻"], ["baggage claim", "", "수하물 찾는 곳", "3"]] };
    stubSheets({ "sheet-en": [sheet] });
    const result = await makeInternal().registerWords("en", "공항", [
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
    const result = await makeInternal().registerWords("en", "호텔", [{ hanzi: "lobby", pinyin: "", meaning: "로비" }]);
    expect(result).toMatchObject({ ok: false, code: "tab_not_found" });
    expect(sheets).toHaveLength(1);
  });

  it("프로필 규칙으로 다시 검증한다 — zh 프로필의 성조 없는 병음은 invalid_words", async () => {
    const fetchMock = stubSheets({ "sheet-zh": [{ id: 1, title: "HSK", rows: [HEADER] }] });
    const result = await makeInternal().registerWords("zh", "HSK", [{ hanzi: "经济", pinyin: "jingji", meaning: "경제" }]);
    expect(result).toMatchObject({ ok: false, code: "invalid_words" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("같은 탭에 동시에 들어온 등록은 차례로 실행되어 서로 덮어쓰지 않는다", async () => {
    const sheet = { id: 1, title: "공항", rows: [["표제어", "보조 표기", "뜻"]] };
    stubSheets({ "sheet-en": [sheet] }, 20);
    const internal = makeInternal();
    const [first, second] = await Promise.all([
      internal.registerWords("en", "공항", [{ hanzi: "gate", pinyin: "", meaning: "탑승구" }]),
      internal.registerWords("en", "공항", [
        { hanzi: "gate", pinyin: "", meaning: "탑승구" },
        { hanzi: "lounge", pinyin: "", meaning: "라운지" },
      ]),
    ]);
    expect(first).toMatchObject({ ok: true, skipped: [] });
    // 두 번째 요청은 첫 쓰기 이후에 A열을 읽으므로 gate를 기존 단어로 본다.
    expect(second).toMatchObject({ ok: true, skipped: ["gate"] });
    expect(sheet.rows).toEqual([
      ["표제어", "보조 표기", "뜻"],
      ["gate", "", "탑승구"],
      ["lounge", "", "라운지"],
    ]);
  });
});

describe("VocaInternal.updateTabSettings", () => {
  it("출제 유형·표시를 탭 관리 화면과 같은 설정 행으로 저장하고, 다른 탭은 기본값을 유지한다", async () => {
    const sheets = [
      { id: 1, title: "공항", rows: [] },
      { id: 2, title: "호텔", rows: [] },
    ];
    stubSheets({ "sheet-en": sheets });
    const internal = makeInternal();
    const result = await internal.updateTabSettings("en", "호텔", { modes: ["m2"], disabled: true });
    expect(result).toEqual({ ok: true, tab: { name: "호텔", modes: ["m2"], disabled: true } });
    // 설정 탭이 없으면 만들고, 키-값 행을 덧붙인다.
    expect(sheets.map((s) => s.title)).toContain("_정보");

    const context = await internal.getContext("en");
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
    const internal = makeInternal();
    await internal.updateTabSettings("en", "공항", { disabled: true });
    const result = await internal.updateTabSettings("en", "공항", { modes: ["m1", "m2"] });
    expect(result).toEqual({ ok: true, tab: { name: "공항", modes: ["m1", "m2"], disabled: true } });
  });

  it("이름을 바꾸면 시트 탭 제목이 바뀌고 단어는 그대로다", async () => {
    const sheet = { id: 1, title: "공항", rows: [["표제어", "보조 표기", "뜻"], ["gate", "", "탑승구", "2"]] };
    stubSheets({ "sheet-en": [sheet] });
    const result = await makeInternal().updateTabSettings("en", "공항", { name: " 공항 영어 " });
    expect(result).toEqual({ ok: true, tab: { name: "공항 영어", modes: ["m1"], disabled: false } });
    expect(sheet.title).toBe("공항 영어");
    expect(sheet.rows[1]).toEqual(["gate", "", "탑승구", "2"]);
  });

  it("같은 이름의 탭이 있으면 아무것도 쓰지 않고 conflict", async () => {
    const sheets = [{ id: 1, title: "공항", rows: [] }, { id: 2, title: "호텔", rows: [] }];
    const fetchMock = stubSheets({ "sheet-en": sheets });
    const result = await makeInternal().updateTabSettings("en", "공항", { disabled: true, name: "호텔" });
    expect(result).toMatchObject({ ok: false, code: "conflict" });
    expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
    expect(sheets.map((s) => s.title)).toEqual(["공항", "호텔"]);
  });

  it("잘못된 값은 시트에 닿기 전에 거절한다", async () => {
    const fetchMock = stubSheets({ "sheet-en": [{ id: 1, title: "공항", rows: [] }] });
    const internal = makeInternal();
    expect(await internal.updateTabSettings("en", "공항", { modes: [] })).toMatchObject({ ok: false, code: "invalid_settings" });
    expect(await internal.updateTabSettings("en", "공항", { name: "_숨김" })).toMatchObject({ ok: false, code: "invalid_tab" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("없는 탭은 tab_not_found", async () => {
    stubSheets({ "sheet-en": [{ id: 1, title: "공항", rows: [] }] });
    expect(await makeInternal().updateTabSettings("en", "기차", { disabled: true })).toMatchObject({ ok: false, code: "tab_not_found" });
  });
});
