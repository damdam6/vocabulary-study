// @vitest-environment jsdom
//
// 등록 화면 테스트 두 묶음:
// - '문제수' 필드 회귀 (세션 설정 플랜 §3.5, #110) — 현재값 프리필·1~500 클라
//   선검증·저장 성공/실패 표시·등록 배치와의 독립성만 다룬다. 이 묶음에서
//   fetchTabs/registerWords는 빈 목록/미사용 고정 응답.
// - 탭 선택 단계 — 진입 시 탭 목록 나열, 선택 → 등록 폼, "탭 변경" 시 입력 유지,
//   목록 조회 실패 재시도, 빈 목록 안내, 제출 바디에 createTab 부재를 고정한다.
//   나머지 묶음은 첫 탭을 고른 뒤(pickTab)의 등록 폼을 다룬다.
// - 오류 행 직접 수정 (#127) — 오류 배너 노출/소멸, 모달 편집→저장 시 배치 전체
//   재검증(valid 승격·duplicate 전환·입력 내 중복 동반 해소), '직접수정' 태그,
//   타이핑 중 포커스 유지, 편집 오버레이의 초기화(재확인)/유지(탭 변경), 제출 payload.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RegisterScreen from "./RegisterScreen.tsx";
import { fire, flush, renderComponent } from "../test-utils.tsx";
import type { ContentType, PublicProfile } from "../lib/api.ts";
import type { WordsResponse } from "../lib/wordsApi.ts";

const { fetchWordsMock, fetchTabsMock, registerWordsMock, postSettingsMock } = vi.hoisted(() => ({
  fetchWordsMock: vi.fn(),
  fetchTabsMock: vi.fn(),
  registerWordsMock: vi.fn(),
  postSettingsMock: vi.fn(),
}));

vi.mock("../lib/wordsApi.ts", () => ({ fetchWords: fetchWordsMock }));
vi.mock("../lib/registerApi.ts", () => ({
  fetchTabs: fetchTabsMock,
  registerWords: registerWordsMock,
}));
vi.mock("../lib/api.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api.ts")>();
  return { ...actual, postSettings: postSettingsMock };
});

const profile: PublicProfile = { id: "hsk6", name: "HSK 6급", modes: ["m1", "m2"], contentType: "zh" };
const wordsResponse: WordsResponse = { profile, words: [], settings: { sessionLimit: 30 }, tts: { enabled: false } };

// React 19의 controlled input은 인스턴스에 자체 value 세터를 얹어 "값이 바뀌었는지"를
// 추적한다 — el.value = x로 직접 대입하면 이 추적을 건너뛰어 이후 dispatchEvent가
// onChange를 못 깨운다. 네이티브 프로토타입의 세터를 직접 호출해야 한다(React 테스트
// 커뮤니티에 알려진 우회법 — react-dom/client + 순수 DOM 이벤트 조합의 불가피한 대가).
function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

let unmountCurrent: (() => void) | null = null;
let currentContainer: HTMLElement | null = null;

// 탭 선택 단계에서 탭을 고른다(이름 생략 시 첫 탭). 등록 폼에 있으면 먼저 "탭 변경"으로 돌아간다.
function pickTab(name?: string) {
  const container = currentContainer!;
  const change = container.querySelector<HTMLButtonElement>(".register-tab-change");
  if (change) fire(() => change.click());
  const items = Array.from(container.querySelectorAll<HTMLButtonElement>(".register-tab-item"));
  const target = name === undefined
    ? items[0]
    : items.find((el) => el.querySelector(".register-tab-item-name")?.textContent === name);
  fire(() => target!.click());
}

beforeEach(() => {
  fetchWordsMock.mockReset();
  fetchWordsMock.mockResolvedValue(wordsResponse);
  fetchTabsMock.mockReset();
  fetchTabsMock.mockResolvedValue(["HSK6"]);
  registerWordsMock.mockReset();
  postSettingsMock.mockReset();
});

afterEach(() => {
  unmountCurrent?.();
  unmountCurrent = null;
  vi.restoreAllMocks();
});

function setup(contentType: ContentType = "zh") {
  const onGoHome = vi.fn();
  const onNavigateTabs = vi.fn();
  const { container, unmount } = renderComponent(
    <RegisterScreen contentType={contentType} onGoHome={onGoHome} onNavigateTabs={onNavigateTabs} />,
  );
  unmountCurrent = unmount;
  currentContainer = container;

  return {
    container,
    onGoHome,
    onNavigateTabs,
    limitInput: () => container.querySelector<HTMLInputElement>("#register-limit-input")!,
    saveButton: () => container.querySelector<HTMLButtonElement>(".register-limit-save-button")!,
    limitFieldErrors: () =>
      Array.from(container.querySelectorAll(".register-limit-field .register-error")).map((el) => el.textContent),
    successMessage: () => container.querySelector(".register-limit-success"),
    textarea: () => container.querySelector<HTMLTextAreaElement>("#register-textarea")!,
    confirmButton: () => container.querySelector<HTMLButtonElement>(".register-confirm-button")!,
    tabItems: () => Array.from(container.querySelectorAll<HTMLButtonElement>(".register-tab-item")),
    currentTab: () => container.querySelector(".register-tab-current-name"),
    submitButton: () => container.querySelector<HTMLButtonElement>(".primary-button"),
    duplicateBanner: () => container.querySelector(".register-confirm-banner"),
    errorBanner: () => container.querySelector(".register-error-banner"),
    fixButton: () => container.querySelector<HTMLButtonElement>(".register-error-fix-button"),
    modal: () => container.querySelector(".register-modal"),
    modalInputs: () => Array.from(container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(".register-modal-input")),
    modalSave: () => container.querySelector<HTMLButtonElement>(".register-modal-save")!,
    modalCancel: () => container.querySelector<HTMLButtonElement>(".register-modal-cancel")!,
    statusCells: () =>
      Array.from(container.querySelectorAll("tbody tr")).map((tr) =>
        Array.from(tr.querySelectorAll(".register-status")).map((el) => el.textContent),
      ),
  };
}

const VALID_BATCH = '{"version":1,"words":[{"hanzi":"经济","pinyin":"jīngjì","meaning":"경제"}]}';

describe("RegisterScreen 문제수 필드", () => {
  it("fetchWords의 settings.sessionLimit을 입력란 현재값으로 프리필한다", async () => {
    const { limitInput } = setup();
    await flush();
    pickTab();

    expect(limitInput().value).toBe("30");
  });

  it("저장하면 postSettings를 호출하고 성공 시 반영값과 성공 문구를 보여준다", async () => {
    postSettingsMock.mockResolvedValue({ sessionLimit: 45 });
    const { limitInput, saveButton, successMessage } = setup();
    await flush();
    pickTab();

    fire(() => setNativeValue(limitInput(), "45"));
    fire(() => saveButton().click());
    await flush();

    expect(postSettingsMock).toHaveBeenCalledWith(45);
    expect(limitInput().value).toBe("45");
    expect(successMessage()?.textContent).toBe("저장되었습니다");
  });

  it.each([
    ["0", "0"],
    ["501", "501"],
    // type="number" 입력란이라 "abc" 같은 순수 문자는 브라우저(jsdom도 동일)가 자체
    // 필터링한다 — 이 입력 타입에서 실제로 들어올 수 있는 비정수 값은 소수점이다.
    ["1.5(비정수)", "1.5"],
  ])("경계값 %s 입력 시 저장 버튼이 비활성화되고 입력값은 유지된다", async (_label, raw) => {
    const { limitInput, saveButton, limitFieldErrors } = setup();
    await flush();
    pickTab();

    fire(() => setNativeValue(limitInput(), raw));

    expect(limitInput().value).toBe(raw);
    expect(saveButton().disabled).toBe(true);
    expect(limitFieldErrors().length).toBeGreaterThan(0);
    expect(postSettingsMock).not.toHaveBeenCalled();
  });

  it("입력을 비우면 저장 버튼이 비활성화되고 오류 문구가 뜬다", async () => {
    const { limitInput, saveButton, limitFieldErrors } = setup();
    await flush();
    pickTab();

    fire(() => setNativeValue(limitInput(), ""));

    expect(saveButton().disabled).toBe(true);
    expect(limitFieldErrors().length).toBeGreaterThan(0);
  });

  it("저장 실패 시 Worker의 오류 문구를 보여주고 입력값을 유지한다", async () => {
    postSettingsMock.mockRejectedValue(new Error("sessionLimit은 1~500 사이의 정수여야 합니다"));
    const { limitInput, saveButton, limitFieldErrors, successMessage } = setup();
    await flush();
    pickTab();

    fire(() => setNativeValue(limitInput(), "45"));
    fire(() => saveButton().click());
    await flush();

    expect(limitFieldErrors()).toEqual(["sessionLimit은 1~500 사이의 정수여야 합니다"]);
    expect(limitInput().value).toBe("45");
    expect(successMessage()).toBeNull();
  });

  it("문제수 필드를 수정·저장해도 등록 배치(텍스트·확인 버튼) 상태에 영향이 없다", async () => {
    postSettingsMock.mockResolvedValue({ sessionLimit: 45 });
    const { limitInput, saveButton, textarea, confirmButton } = setup();
    await flush();
    pickTab();

    fire(() => setNativeValue(textarea(), '{"version":1,"words":[]}'));
    expect(confirmButton().disabled).toBe(false);

    fire(() => setNativeValue(limitInput(), "45"));
    fire(() => saveButton().click());
    await flush();

    // 문제수 저장이 끝난 뒤에도 붙여넣은 텍스트·확인 가능 상태가 그대로다.
    expect(textarea().value).toBe('{"version":1,"words":[]}');
    expect(confirmButton().disabled).toBe(false);
  });
});

describe("RegisterScreen 탭 선택 단계", () => {
  it("진입하면 폼 대신 탭 목록 전체가 항목 수와 함께 나열된다", async () => {
    fetchTabsMock.mockResolvedValue(["HSK6", "HSK7", "회화"]);
    fetchWordsMock.mockResolvedValue({
      ...wordsResponse,
      words: [
        { tab: "HSK6", hanzi: "经济", pinyin: "jīngjì", meaning: "경제", m1: 0, m2: 0, nextReview: null, interval: null },
      ],
    });
    const { container, tabItems } = setup();
    await flush();

    expect(tabItems().map((el) => el.textContent)).toEqual(["HSK61개", "HSK70개", "회화0개"]);
    expect(container.querySelector("#register-textarea")).toBeNull();
    expect(container.querySelector(".dropdown")).toBeNull();
  });

  it("탭을 고르면 그 탭의 등록 폼으로 넘어가고, 탭 변경으로 목록에 돌아와도 입력이 유지된다", async () => {
    fetchTabsMock.mockResolvedValue(["HSK6", "HSK7"]);
    const { container, textarea, currentTab, tabItems } = setup();
    await flush();

    pickTab("HSK7");
    expect(currentTab()?.textContent).toBe("HSK7");
    fire(() => setNativeValue(textarea(), VALID_BATCH));

    fire(() => container.querySelector<HTMLButtonElement>(".register-tab-change")!.click());
    expect(tabItems()).toHaveLength(2);
    pickTab("HSK6");
    expect(currentTab()?.textContent).toBe("HSK6");
    expect(textarea().value).toBe(VALID_BATCH);
  });

  it("탭 목록 조회 실패 시 다시 시도할 수 있다", async () => {
    fetchTabsMock.mockRejectedValueOnce(new Error("boom"));
    const { container, tabItems } = setup();
    await flush();

    expect(container.textContent).toContain("탭 목록을 불러오지 못했습니다");
    fire(() => container.querySelector<HTMLButtonElement>(".retry-fetch-button")!.click());
    await flush();
    expect(tabItems().map((el) => el.textContent)).toEqual(["HSK60개"]);
  });

  it("탭이 없으면 안내를 보여주고 탭 관리로 이동할 수 있다", async () => {
    fetchTabsMock.mockResolvedValue([]);
    const { container, onNavigateTabs } = setup();
    await flush();

    expect(container.textContent).toContain("등록할 수 있는 탭이 없습니다");
    fire(() => container.querySelector<HTMLButtonElement>(".register-header .register-tab-manage")!.click());
    expect(onNavigateTabs).toHaveBeenCalledTimes(1);
  });

  it("고른 탭으로 제출하며 바디에 createTab은 포함되지 않는다", async () => {
    fetchTabsMock.mockResolvedValue(["HSK6", "HSK7"]);
    registerWordsMock.mockResolvedValue({ tab: "HSK7", created: false, added: [], skipped: [] });
    const { textarea, confirmButton, submitButton } = setup();
    await flush();
    pickTab("HSK7");

    fire(() => setNativeValue(textarea(), VALID_BATCH));
    fire(() => confirmButton().click());
    fire(() => submitButton()!.click());
    await flush();

    // toHaveBeenCalledWith는 정확 일치 — createTab 키가 없음을 함께 고정한다.
    expect(registerWordsMock).toHaveBeenCalledWith({
      tab: "HSK7",
      words: [{ hanzi: "经济", pinyin: "jīngjì", meaning: "경제" }],
    });
  });

  it("등록 완료 후 '단어 등록으로'는 같은 탭의 빈 등록 폼으로 돌아가고 단어 목록을 다시 불러온다", async () => {
    fetchTabsMock.mockResolvedValue(["HSK6", "HSK7"]);
    const added = { hanzi: "经济", pinyin: "jīngjì", meaning: "경제" };
    registerWordsMock.mockResolvedValue({ tab: "HSK7", created: false, added: [added], skipped: [] });
    const { container, onGoHome, textarea, confirmButton, submitButton, currentTab } = setup();
    await flush();
    pickTab("HSK7");

    fire(() => setNativeValue(textarea(), VALID_BATCH));
    fire(() => confirmButton().click());
    fire(() => submitButton()!.click());
    await flush();

    const back = container.querySelector<HTMLButtonElement>(".register-more-button")!;
    expect(back.textContent).toBe("단어 등록으로");
    expect(container.querySelector('[aria-label="홈으로"].primary-button')).toBeNull();

    fetchWordsMock.mockResolvedValue({ ...wordsResponse, words: [{ ...added, tab: "HSK7" }] });
    fire(() => back.click());
    await flush();

    expect(onGoHome).not.toHaveBeenCalled();
    expect(fetchWordsMock).toHaveBeenCalledTimes(2);
    expect(currentTab()?.textContent).toBe("HSK7");
    expect(textarea().value).toBe("");
    expect(container.querySelector("tbody tr")).toBeNull();

    // 다시 불러온 목록 기준으로 방금 등록한 단어는 중복으로 잡힌다.
    fire(() => setNativeValue(textarea(), VALID_BATCH));
    fire(() => confirmButton().click());
    expect(container.querySelector(".register-confirm-banner")).not.toBeNull();
  });
});
describe("RegisterScreen 오류 행 직접 수정 (#127)", () => {
  // 병음에 성조가 없어 blocked가 되는 행 + 정상 행 하나.
  const MIXED_BATCH = JSON.stringify({
    version: 1,
    words: [
      { hanzi: "经济", pinyin: "wrong", meaning: "경제" },
      { hanzi: "社会", pinyin: "shèhuì", meaning: "사회" },
    ],
  });

  function wordIn(tab: string, hanzi: string, pinyin: string, meaning: string) {
    return { tab, hanzi, pinyin, meaning, m1: 0, m2: 0, nextReview: null, interval: null };
  }

  // 탭이 선택된 상태에서 텍스트를 확인까지 마친 화면을 만든다(제출 게이트를 열어 두려고).
  async function confirmed(batch: string, tabs: string[] = ["HSK6"], contentType: ContentType = "zh") {
    fetchTabsMock.mockResolvedValue(tabs);
    const api = setup(contentType);
    await flush();
    pickTab();
    fire(() => setNativeValue(api.textarea(), batch));
    fire(() => api.confirmButton().click());
    return api;
  }

  it("blocked 행이 있으면 오류 배너가 뜨지만 제출은 막지 않는다", async () => {
    const { errorBanner, fixButton, submitButton } = await confirmed(MIXED_BATCH);

    expect(errorBanner()?.textContent).toContain("오류 1건은 등록되지 않습니다.");
    expect(fixButton()).not.toBeNull();
    // 중복 배너와 달리 오류 배너는 확인 대상이 아니다 — 정상 행이 있으면 그대로 제출 가능.
    expect(submitButton()!.disabled).toBe(false);
  });

  it("blocked 행이 없으면 오류 배너가 뜨지 않는다", async () => {
    const { errorBanner } = await confirmed(VALID_BATCH);

    expect(errorBanner()).toBeNull();
  });

  it("모달에서 값을 고쳐 저장하면 제출 가능한 경고로 바뀌고 오류 배너가 사라지며 '직접수정' 태그가 병기된다", async () => {
    const { fixButton, modal, modalInputs, modalSave, errorBanner, statusCells } =
      await confirmed(MIXED_BATCH);

    fire(() => fixButton()!.click());
    // 모달에는 blocked 행만 — 행 하나 × 세 입력.
    expect(modalInputs()).toHaveLength(3);
    expect(modal()?.textContent).toContain("경성은 허용되지 않습니다");

    fire(() => setNativeValue(modalInputs()[1], "jīngjì"));
    fire(() => modalSave().click());

    expect(modal()).toBeNull();
    expect(errorBanner()).toBeNull();
    // 상태 배지를 대체하지 않고 그 옆에 붙는다. 손대지 않은 둘째 행에는 태그가 없다.
    expect(statusCells()).toEqual([["경고", "직접수정"], ["경고"]]);
  });

  it("취소하면 편집값을 버린다", async () => {
    const { fixButton, modal, modalInputs, modalCancel, errorBanner, statusCells } =
      await confirmed(MIXED_BATCH);

    fire(() => fixButton()!.click());
    fire(() => setNativeValue(modalInputs()[1], "jīngjì"));
    fire(() => modalCancel().click());

    expect(modal()).toBeNull();
    expect(errorBanner()).not.toBeNull();
    expect(statusCells()).toEqual([["오류"], ["경고"]]);
  });

  it("고쳐도 여전히 blocked면 오류로 남고 사유가 갱신된다", async () => {
    const { fixButton, modalInputs, modalSave, errorBanner, container, statusCells } =
      await confirmed(MIXED_BATCH);

    // 병음은 그대로 틀린 채 뜻을 비운다 — 사유가 "빈 값" 쪽으로 늘어난다.
    fire(() => fixButton()!.click());
    fire(() => setNativeValue(modalInputs()[2], ""));
    fire(() => modalSave().click());

    expect(errorBanner()).not.toBeNull();
    expect(container.textContent).toContain("뜻이 비어 있습니다");
    expect(statusCells()).toEqual([["오류", "직접수정"], ["경고"]]);
  });

  it("표제어를 시트에 있는 값으로 고치면 중복으로 전환되고 중복 확인이 다시 요구된다", async () => {
    fetchWordsMock.mockResolvedValue({ ...wordsResponse, words: [wordIn("HSK6", "文化", "wénhuà", "문화")] });
    const { fixButton, modalInputs, modalSave, duplicateBanner, submitButton, statusCells } =
      await confirmed(MIXED_BATCH);

    expect(duplicateBanner()).toBeNull();

    fire(() => fixButton()!.click());
    fire(() => setNativeValue(modalInputs()[0], "文化"));
    fire(() => setNativeValue(modalInputs()[1], "wénhuà"));
    fire(() => modalSave().click());

    expect(statusCells()).toEqual([["중복", "직접수정"], ["경고"]]);
    // 중복 서명이 생겼으니 확인 전까지 제출이 막힌다.
    expect(duplicateBanner()).not.toBeNull();
    expect(submitButton()!.disabled).toBe(true);
  });

  it("입력 내 중복 두 행 중 하나만 고치면 손대지 않은 짝 행의 오류도 함께 풀린다", async () => {
    const duplicatedBatch = JSON.stringify({
      version: 1,
      words: [
        { hanzi: "经济", pinyin: "jīngjì", meaning: "경제" },
        { hanzi: "经济", pinyin: "jīngjì", meaning: "경제(중복)" },
      ],
    });
    const { fixButton, modalInputs, modalSave, errorBanner, statusCells } = await confirmed(duplicatedBatch);

    expect(statusCells()).toEqual([["오류"], ["오류"]]);

    // 모달에는 blocked 두 행이 모두 뜬다 — 첫 행만 다른 한자로 고친다.
    fire(() => fixButton()!.click());
    expect(modalInputs()).toHaveLength(6);
    fire(() => setNativeValue(modalInputs()[0], "文化"));
    fire(() => setNativeValue(modalInputs()[1], "wénhuà"));
    fire(() => setNativeValue(modalInputs()[2], "문화"));
    fire(() => modalSave().click());

    expect(errorBanner()).toBeNull();
    // 태그는 실제로 고친 행에만 — 짝 행은 손대지 않았지만 중복이 풀려 정상이 된다.
    expect(statusCells()).toEqual([["경고", "직접수정"], ["경고"]]);
  });

  it("generic 프로필에서는 모달 라벨이 표제어/보조 표기/뜻으로 갈린다", async () => {
    const genericBatch = JSON.stringify({
      version: 1,
      contentType: "generic",
      words: [{ term: "take off", note: "구동사", meaning: "" }],
    });
    const { fixButton, container, modalInputs } = await confirmed(genericBatch, ["HSK6"], "generic");

    fire(() => fixButton()!.click());

    expect(
      Array.from(container.querySelectorAll(".register-modal-field-label")).map((el) => el.textContent),
    ).toEqual(["표제어", "보조 표기", "뜻"]);
    expect(modalInputs().map((input) => input.value)).toEqual(["take off", "구동사", ""]);
  });

  it("모달 입력은 타이핑 중 포커스를 유지한다 (index 고정 key)", async () => {
    const { fixButton, modalInputs } = await confirmed(MIXED_BATCH);

    fire(() => fixButton()!.click());
    const headword = modalInputs()[0];
    fire(() => headword.focus());
    fire(() => setNativeValue(headword, "文"));

    // key에 값이 섞이면 input이 re-mount되어 포커스가 body로 떨어진다.
    expect(modalInputs()[0]).toBe(headword);
    expect(document.activeElement).toBe(headword);
    expect(modalInputs()[0].value).toBe("文");
  });

  it("텍스트를 고쳐 재확인하면 편집 오버레이가 초기화된다", async () => {
    const { fixButton, modalInputs, modalSave, textarea, confirmButton, statusCells } =
      await confirmed(MIXED_BATCH);

    fire(() => fixButton()!.click());
    fire(() => setNativeValue(modalInputs()[1], "jīngjì"));
    fire(() => modalSave().click());
    expect(statusCells()).toEqual([["경고", "직접수정"], ["경고"]]);

    // 분류 결과가 같아지는 변경(공백 추가)이라도 텍스트가 달라졌으면 오버레이는 버린다.
    fire(() => setNativeValue(textarea(), `${MIXED_BATCH} `));
    fire(() => confirmButton().click());

    expect(statusCells()).toEqual([["오류"], ["경고"]]);
  });

  it("탭만 바꾸면 편집 오버레이가 유지된다", async () => {
    const { fixButton, modalInputs, modalSave, statusCells } = await confirmed(
      MIXED_BATCH,
      ["HSK6", "HSK7"],
    );

    fire(() => fixButton()!.click());
    fire(() => setNativeValue(modalInputs()[1], "jīngjì"));
    fire(() => modalSave().click());

    pickTab("HSK7");

    // 탭 변경은 텍스트 게이트 밖 — 분류만 다시 돌고 편집값·태그는 살아 있다.
    expect(statusCells()).toEqual([["경고", "직접수정"], ["경고"]]);
  });

  it("전 행이 blocked라 막혀 있던 제출이 수정으로 valid가 생기면 활성화된다", async () => {
    const allBlocked = JSON.stringify({ version: 1, words: [{ hanzi: "经济", pinyin: "wrong", meaning: "경제" }] });
    const { submitButton, fixButton, modalInputs, modalSave } = await confirmed(allBlocked);

    expect(submitButton()!.disabled).toBe(true);

    fire(() => fixButton()!.click());
    fire(() => setNativeValue(modalInputs()[1], "jīngjì"));
    fire(() => modalSave().click());

    expect(submitButton()!.disabled).toBe(false);
  });

  it("제출 payload는 편집 후 값 기준이고 blocked 행은 그대로 제외된다", async () => {
    registerWordsMock.mockResolvedValue({ tab: "HSK6", created: false, added: [], skipped: [] });
    const batch = JSON.stringify({
      version: 1,
      words: [
        { hanzi: "经济", pinyin: "wrong", meaning: "경제" },
        { hanzi: "社会", pinyin: "shèhuì", meaning: "사회" },
        { hanzi: "文化", pinyin: "nope", meaning: "문화" },
      ],
    });
    const { fixButton, modalInputs, modalSave, submitButton } = await confirmed(batch);

    // 첫 blocked 행만 고치고 둘째(文化)는 오류로 남긴다.
    fire(() => fixButton()!.click());
    fire(() => setNativeValue(modalInputs()[1], "jīngjì"));
    fire(() => modalSave().click());
    fire(() => submitButton()!.click());
    await flush();

    // 정확 일치 — '직접수정'은 표시 전용이라 와이어에 실리지 않는다.
    expect(registerWordsMock).toHaveBeenCalledWith({
      tab: "HSK6",
      words: [
        { hanzi: "经济", pinyin: "jīngjì", meaning: "경제" },
        { hanzi: "社会", pinyin: "shèhuì", meaning: "사회" },
      ],
    });
  });
});

// #174: 형식 오류·의미 경고·중복은 별도 상태이며 실제 전송값과 집계가 일치해야 한다.
describe("RegisterScreen 문장·병음 검토", () => {
  const sentence = { hanzi: "我今天很忙。", pinyin: "wǒ jīntiān hěn máng.", meaning: "나는 오늘 매우 바쁘다." };
  const warning = { hanzi: "经济", pinyin: "nǐ hǎo", meaning: "경제" };
  const invalid = { hanzi: "天气", pinyin: "tian1qi4", meaning: "날씨" };
  const duplicate = { hanzi: "行", pinyin: "háng", meaning: "줄" };
  function existing(hanzi: string, tab = "HSK6") {
    return { ...sentence, tab, hanzi, m1: 0, m2: 0, nextReview: null, interval: null };
  }
  async function preview(words: unknown[]) {
    fetchTabsMock.mockResolvedValue(["HSK6", "HSK7"]);
    const api = setup();
    await flush();
    pickTab();
    fire(() => setNativeValue(api.textarea(), JSON.stringify({ version: 1, words })));
    fire(() => api.confirmButton().click());
    return api;
  }
  function openReview(api: ReturnType<typeof setup>) {
    fire(() => api.container.querySelector<HTMLButtonElement>(".register-warning-fix-button")!.click());
  }
  function acknowledge(api: ReturnType<typeof setup>) {
    fire(() => api.duplicateBanner()!.querySelector<HTMLButtonElement>("button")!.click());
  }

  it("네 상태를 배타적으로 집계하고 경고/중복을 보내며 차단만 제외한다", async () => {
    fetchWordsMock.mockResolvedValue({ ...wordsResponse, words: [existing("　行 ")] });
    // 전송 중 재클릭으로 같은 배치가 중복 전송되지 않는다.
    registerWordsMock.mockReturnValue(new Promise(() => {}));
    const api = await preview([sentence, warning, invalid, duplicate]);
    expect(api.statusCells()).toEqual([["정상"], ["경고"], ["오류"], ["중복"]]);
    expect(api.container.querySelector(".register-summary")?.textContent).toContain("정상 1건 · 경고 1건 · 오류 1건 · 중복 1건 · 전송 3건");
    expect(api.container.querySelector(".register-warning-banner")?.textContent).toContain("병음 검토 2건 (중복 포함)");
    expect(api.submitButton()!.disabled).toBe(true);
    acknowledge(api);
    fire(() => api.submitButton()!.click());
    fire(() => api.submitButton()!.click());
    expect(registerWordsMock).toHaveBeenCalledTimes(1);
    expect(registerWordsMock).toHaveBeenCalledWith({ tab: "HSK6", words: [sentence, warning, duplicate] });
  });

  it("경고만 있는 배치는 추가 확인 없이 정규화된 원문으로 제출한다", async () => {
    registerWordsMock.mockResolvedValue({ tab: "HSK6", added: [warning], skipped: [] });
    const normalized = { hanzi: "我有2本书。", pinyin: "wǒ yǒu liǎng běn shū.", meaning: "나는 책이 두 권 있다." };
    const api = await preview([{ ...normalized, hanzi: `　${normalized.hanzi} `, pinyin: normalized.pinyin.normalize("NFD") }]);
    expect(api.statusCells()).toEqual([["경고"]]);
    expect(api.submitButton()!.disabled).toBe(false);
    fire(() => api.submitButton()!.click());
    await flush();
    expect(registerWordsMock).toHaveBeenCalledWith({ tab: "HSK6", words: [normalized] });
  });

  it("경고 수정→정상 전환과 취소·직접수정 태그·제출값을 검증한다", async () => {
    registerWordsMock.mockResolvedValue({ tab: "HSK6", added: [], skipped: [] });
    const api = await preview([{ ...sentence, pinyin: "wǒ jīntiān hěn hǎo." }]);
    openReview(api);
    fire(() => setNativeValue(api.modalInputs()[1], sentence.pinyin));
    fire(() => api.modalCancel().click());
    expect(api.statusCells()).toEqual([["경고"]]);
    openReview(api);
    fire(() => setNativeValue(api.modalInputs()[1], sentence.pinyin));
    fire(() => api.modalSave().click());
    expect(api.statusCells()).toEqual([["정상", "직접수정"]]);
    expect(api.container.querySelector(".register-warning-banner")).toBeNull();
    fire(() => api.submitButton()!.click());
    await flush();
    expect(registerWordsMock).toHaveBeenCalledWith({ tab: "HSK6", words: [sentence] });
  });

  it.each(["\t", "\n"])("경고 수정값에 %j이 남으면 차단하고 다시 고치면 재검토한다", async (control) => {
    const api = await preview([{ ...sentence, pinyin: "wǒ jīntiān hěn hǎo." }]);
    openReview(api);
    fire(() => setNativeValue(api.modalInputs()[1], sentence.pinyin + control));
    fire(() => api.modalSave().click());
    expect(api.statusCells()).toEqual([["오류", "직접수정"]]);
    expect(api.submitButton()!.disabled).toBe(true);
    fire(() => api.fixButton()!.click());
    fire(() => setNativeValue(api.modalInputs()[1], "wǒ jīntiān hěn hǎo."));
    fire(() => api.modalSave().click());
    expect(api.statusCells()).toEqual([["경고"]]); // 원본으로 되돌렸으므로 직접수정 해제
    expect(api.submitButton()!.disabled).toBe(false);
  });

  it("경고→중복 전환·탭 변경 시 확인을 다시 요구하고 편집값을 유지한다", async () => {
    fetchWordsMock.mockResolvedValue({ ...wordsResponse, words: [existing("行"), existing("行", "HSK7")] });
    const api = await preview([warning]);
    openReview(api);
    fire(() => setNativeValue(api.modalInputs()[0], "行"));
    fire(() => api.modalSave().click());
    expect(api.statusCells()).toEqual([["중복", "직접수정"]]);
    expect(api.submitButton()!.disabled).toBe(true);
    acknowledge(api);
    expect(api.submitButton()!.disabled).toBe(false);
    pickTab("HSK7");
    expect(api.statusCells()).toEqual([["중복", "직접수정"]]);
    expect(api.submitButton()!.disabled).toBe(true);
    expect(api.duplicateBanner()).not.toBeNull();
  });

  it("배치 내 중복을 경고 수정으로 만들면 양쪽 행을 차단한다", async () => {
    const api = await preview([warning, sentence]);
    openReview(api);
    fire(() => setNativeValue(api.modalInputs()[0], sentence.hanzi));
    fire(() => setNativeValue(api.modalInputs()[1], sentence.pinyin));
    fire(() => api.modalSave().click());
    expect(api.statusCells()).toEqual([["오류", "직접수정"], ["오류"]]);
    expect(api.submitButton()!.disabled).toBe(true);
    expect(registerWordsMock).not.toHaveBeenCalled();
  });

  it("쉼표 연결 결과가 같은 서로 다른 중복 집합도 재확인한다", async () => {
    fetchWordsMock.mockResolvedValue({ ...wordsResponse, words: ["你", "我,天", "你,我", "天"].map((h) => existing(h)) });
    const word = (hanzi: string) => ({ hanzi, pinyin: hanzi.replace(/你/g, "nǐ").replace(/我/g, "wǒ").replace(/天/g, "tiān"), meaning: "뜻" });
    const api = await preview([word("你"), word("我,天")]);
    acknowledge(api);
    expect(api.submitButton()!.disabled).toBe(false);
    fire(() => setNativeValue(api.textarea(), JSON.stringify({ version: 1, words: [word("你,我"), word("天")] })));
    expect(api.submitButton()).toBeNull(); // 재확인 전 미리보기/제출 숨김
    fire(() => api.confirmButton().click());
    expect(api.duplicateBanner()).not.toBeNull();
    expect(api.submitButton()!.disabled).toBe(true);
  });

  it("경고 편집 후 JSON 재확인은 오버레이를 버린다", async () => {
    const original = { ...sentence, pinyin: "wǒ jīntiān hěn hǎo." };
    const api = await preview([original]);
    openReview(api);
    fire(() => setNativeValue(api.modalInputs()[1], sentence.pinyin));
    fire(() => api.modalSave().click());
    expect(api.statusCells()).toEqual([["정상", "직접수정"]]);
    fire(() => setNativeValue(api.textarea(), JSON.stringify({ version: 1, words: [original] }) + " "));
    fire(() => api.confirmButton().click());
    expect(api.statusCells()).toEqual([["경고"]]);
  });

  it("양끝 개행 오류 행이 있어도 정상 짝 행은 실제로 전송한다", async () => {
    registerWordsMock.mockResolvedValue({ tab: "HSK6", added: [sentence], skipped: [] });
    const api = await preview([sentence, { ...sentence, hanzi: sentence.hanzi + "\n" }]);
    expect(api.statusCells()).toEqual([["정상"], ["오류"]]);
    expect(api.container.querySelector(".register-summary")?.textContent).toContain("전송 1건");
    expect(api.submitButton()!.disabled).toBe(false);
    fire(() => api.submitButton()!.click());
    await flush();
    expect(registerWordsMock).toHaveBeenCalledWith({ tab: "HSK6", words: [sentence] });
  });

  it.each([false, true])("정규화된 검토 행을 그대로 저장해도 직접수정이 붙지 않는다 (중복=%s)", async (isDuplicate) => {
    const normalized = { hanzi: "经济", pinyin: "jīngjì", meaning: "경제" };
    if (isDuplicate) fetchWordsMock.mockResolvedValue({ ...wordsResponse, words: [existing("经济")] });
    registerWordsMock.mockResolvedValue({ tab: "HSK6", added: [], skipped: [] });
    const api = await preview([{ ...normalized, hanzi: "　 经济  ", pinyin: normalized.pinyin.normalize("NFD") }]);
    openReview(api);
    expect(api.modalInputs().map((input) => input.value)).toEqual([normalized.hanzi, normalized.pinyin, normalized.meaning]);
    fire(() => api.modalSave().click());
    expect(api.statusCells()).toEqual([[isDuplicate ? "중복" : "경고"]]);
    if (isDuplicate) acknowledge(api);
    fire(() => api.submitButton()!.click());
    await flush();
    expect(registerWordsMock).toHaveBeenCalledWith({ tab: "HSK6", words: [normalized] });
  });

  it("기존 직접수정은 무변경 저장으로 사라지지 않고 원래 표시값으로 되돌리면 해제된다", async () => {
    const api = await preview([{ ...warning, hanzi: " 经济 ", pinyin: warning.pinyin.normalize("NFD") }]);
    openReview(api);
    fire(() => setNativeValue(api.modalInputs()[2], "수정한 뜻"));
    fire(() => api.modalSave().click());
    expect(api.statusCells()).toEqual([["경고", "직접수정"]]);
    openReview(api);
    fire(() => api.modalSave().click());
    expect(api.statusCells()).toEqual([["경고", "직접수정"]]);
    openReview(api);
    expect(api.modalInputs()[2].value).toBe("수정한 뜻");
    fire(() => setNativeValue(api.modalInputs()[2], warning.meaning));
    fire(() => api.modalSave().click());
    expect(api.statusCells()).toEqual([["경고"]]);
  });

});
