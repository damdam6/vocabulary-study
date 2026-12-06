/**
 * MCP 등록 입력의 사전 검증 — 웹 등록 화면과 같은 shared/registerValidation 규칙으로 행마다
 * 사유를 만든다. API(vocabulary-study)는 한 행만 틀려도 요청 전체를 고정 문구로 거절하므로,
 * 모델이 고쳐 다시 보낼 수 있게 쓰기 전에 여기서 행 번호와 사유를 돌려준다. 최종 검증은 여전히 API가 한다.
 */

import type { ContentType, RegistrationWord } from "../../shared/registration.ts";
import { classifyRegistrationRows, extractRegistrationWords, PINYIN_MISMATCH_WARNING } from "../../shared/registerValidation.ts";

export interface RowNote {
  /** 1부터 세는 입력 순서. */
  row: number;
  headword: string;
  messages: string[];
}

export type PreparedWords =
  /** 저장할 수 없는 행이 있다 — 아무것도 쓰지 않는다. */
  | { kind: "blocked"; issues: RowNote[] }
  /** 사전 발음과 어긋난 병음이 있고 확인 플래그가 없다 — 아무것도 쓰지 않는다. */
  | { kind: "needs_review"; warnings: RowNote[] }
  | { kind: "ready"; words: RegistrationWord[]; warnings: RowNote[] };

export function prepareWords(rawWords: readonly unknown[], contentType: ContentType, acceptWarnings: boolean): PreparedWords {
  // 시트 내 중복은 API가 건너뛰므로 기존 표제어 집합은 비워 둔다 — 여기서는 입력 자체만 본다.
  const rows = classifyRegistrationRows(extractRegistrationWords(rawWords, contentType), new Set(), contentType);

  const issues = rows.flatMap((row, i) => (row.status === "blocked" ? [{ row: i + 1, headword: row.hanzi, messages: row.reasons }] : []));
  if (issues.length > 0) return { kind: "blocked", issues };

  // 다음자가 섞여 자동 확인하지 못한 행(웹의 "확인하지 못했어요" 경고)은 막지 않는다 — 문장 대부분이
  // 해당돼 매번 막으면 확인 플래그가 형식적인 절차가 된다. 사전 후보와 어긋난 행만 확인을 받는다.
  const warnings = rows.flatMap((row, i) =>
    row.warnings?.includes(PINYIN_MISMATCH_WARNING) ? [{ row: i + 1, headword: row.hanzi, messages: [PINYIN_MISMATCH_WARNING] }] : []);
  if (warnings.length > 0 && !acceptWarnings) return { kind: "needs_review", warnings };

  return { kind: "ready", words: rows.map(({ hanzi, pinyin, meaning }) => ({ hanzi, pinyin, meaning })), warnings };
}

/** 사람이 읽을 목록 — 길면 앞부분만 보이고 나머지 개수를 붙인다. */
export function listPreview(items: readonly string[], limit = 20): string {
  const shown = items.slice(0, limit).join(", ");
  return items.length > limit ? `${shown} 외 ${items.length - limit}개` : shown;
}

export function formatRowNotes(notes: readonly RowNote[], limit = 30): string {
  const lines = notes.slice(0, limit).map((note) => `- ${note.row}번째 "${note.headword}": ${note.messages.join(" / ")}`);
  if (notes.length > limit) lines.push(`- 외 ${notes.length - limit}행`);
  return lines.join("\n");
}
