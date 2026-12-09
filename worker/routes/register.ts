/**
 * POST /api/words/register — 단어 등록 시스템 플랜(`docs/plans/word-registration-system.md`) §6,
 * 3단계(저장). 클라이언트가 보낸 단어 배열을 인증 프로필의 contentType으로 재검증하고
 * (등록 일반화 플랜 `docs/plans/registration-generalization.md` §3.2·§3.3), 탭 내 중복 A열 값은
 * 스킵, 신규 단어만 마지막 데이터 행 아래 A·B·C열에 append-only로 기록한다(D열 이후 절대 불가침).
 * 쓰기 구간은 시트·탭별 TabWriteQueue(Durable Object)가 한 번에 하나씩 실행한다.
 * createTab이면 새 탭을 생성한다(lib/tabs.ts 공통 로직 — 헤더 복사/기본 헤더 부트스트랩 §3.3).
 * 탭 생성의 주 경로는 POST /api/tabs(#120, 등록 화면 "생성" 버튼)로 옮겨졌고 클라이언트는
 * 더 이상 createTab을 보내지 않는다 — 이 경로는 계약 호환으로만 유지한다.
 */

import { createWordTab } from "../lib/tabs.ts";
import { getWordTabTitles } from "../lib/words.ts";
import { MAX_REGISTER_WORDS, normalizeTabName, parseRegisterWords, type RegisterWord } from "../lib/register.ts";
import type { Profile } from "../lib/profiles.ts";
import { appendWordsSerialized } from "../lib/writeQueue.ts";

export type RegisterErrorCode = "invalid_body" | "invalid_tab" | "invalid_words" | "tab_not_found";

export type RegisterOutcome =
  | { ok: true; tab: string; created: boolean; added: RegisterWord[]; skipped: string[] }
  | { ok: false; code: RegisterErrorCode; error: string };

/**
 * 등록 본문(`{ tab, createTab?, words }`)을 검증하고 저장한다. HTTP 라우트와 MCP 내부 진입점
 * (worker/internal.ts)이 같은 규칙을 쓰도록 Request와 분리했다. 실패는 모두 400 성격이다.
 */
export async function registerWordsForProfile(env: Env, profile: Profile, body: unknown): Promise<RegisterOutcome> {
  if (typeof body !== "object" || body === null) {
    return { ok: false, code: "invalid_body", error: "tab, words[] 필드가 필요합니다" };
  }

  const { tab: rawTab, createTab, words: rawWords } = body as Record<string, unknown>;
  if (createTab !== undefined && typeof createTab !== "boolean") {
    return { ok: false, code: "invalid_body", error: "createTab은 boolean이어야 합니다" };
  }

  const tabResult = normalizeTabName(rawTab);
  if ("error" in tabResult) {
    return { ok: false, code: "invalid_tab", error: tabResult.error };
  }

  const words = parseRegisterWords(rawWords, profile.contentType);
  if (!words) {
    // 인증 프로필에 맞는 형식·길이 제한을 안내한다.
    const error =
      profile.contentType === "generic"
        ? "words[]는 hanzi(표제어)/pinyin(보조 표기)/meaning(뜻) 필드가 필요합니다 — " +
          "표제어·뜻은 공백 아닌 문자열, 보조 표기는 문자열(빈칸 허용), 배열 내 표제어 중복 금지이며 " +
          `최대 ${MAX_REGISTER_WORDS}건까지 등록할 수 있습니다`
        : "words[]는 hanzi/pinyin/meaning 필수 문자열과 NFC·trim 기준 배열 내 원문 중복 금지, " +
          "중국어 원문은 한자(U+4E00–U+9FFF) 포함 1~200 코드 포인트와 허용 문자, " +
          "병음은 1~1,000 코드 포인트와 모든 한자 음절의 사전 성조 필수(경성·변조·숫자 금지), " +
          "원문·병음의 탭·개행·제어문자는 금지이며 " +
          `최대 ${MAX_REGISTER_WORDS}건까지 등록할 수 있습니다`;
    return { ok: false, code: "invalid_words", error };
  }

  const wordTabs = await getWordTabTitles(env, profile.sheetId);
  const targetTab = tabResult.name;
  let created = false;

  if (!wordTabs.includes(targetTab)) {
    if (!createTab) {
      return { ok: false, code: "tab_not_found", error: "존재하지 않는 탭입니다. 새로 만들려면 createTab을 지정하세요" };
    }
    await createWordTab(env, profile.sheetId, targetTab, wordTabs, profile.contentType);
    created = true;
  }

  const { toAdd, skipped } = await appendWordsSerialized(env, profile.sheetId, targetTab, words, profile.contentType);
  return { ok: true, tab: targetTab, created, added: toAdd, skipped };
}

export async function handleWordsRegister(
  request: Request,
  env: Env,
  profile: Profile,
): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const outcome = await registerWordsForProfile(env, profile, body);
  if (!outcome.ok) {
    return Response.json({ error: outcome.error }, { status: 400 });
  }
  const { tab, created, added, skipped } = outcome;
  return Response.json({ tab, created, added, skipped });
}
