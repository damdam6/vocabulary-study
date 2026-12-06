/**
 * 등록의 시트 쓰기 구간 — 탭의 A열을 읽어 중복을 거르고, 마지막 데이터 행 아래 A·B·C열에만
 * 쓴다(D열 이후 불가침). 읽기부터 쓰기까지 사이에 같은 탭의 다른 등록이 끼면 두 요청이 같은
 * 행 번호를 골라 앞선 단어를 덮어쓰므로, 호출자는 반드시 TabWriteQueue(시트·탭별 Durable
 * Object)를 거쳐 한 번에 하나씩 실행한다.
 */

import { getValues, updateValues } from "./sheets.ts";
import { partitionByExisting, type PartitionResult, type RegisterWord } from "./register.ts";
import type { ContentType } from "./profiles.ts";

export async function appendNewWords(
  env: Env,
  sheetId: string,
  tab: string,
  words: RegisterWord[],
  contentType: ContentType,
): Promise<PartitionResult> {
  // 행 번호를 캐시하지 않고 매 요청 재탐색한다(PRD 4.2) — 중복 검사용으로 읽은 A2:A 결과를
  // 그대로 다음 빈 행 계산에 재사용해 A·B·C열에만 명시적 range로 쓴다.
  const existingRows = await getValues(env, sheetId, tab, "A2:A");
  const existingHanzi = existingRows.map((row) => row[0]).filter((v): v is string => !!v);

  const result = partitionByExisting(words, existingHanzi, contentType);

  if (result.toAdd.length > 0) {
    const nextRow = existingRows.length + 2;
    const lastRow = nextRow + result.toAdd.length - 1;
    const values = result.toAdd.map((w) => [w.hanzi, w.pinyin, w.meaning]);
    await updateValues(env, sheetId, tab, `A${nextRow}:C${lastRow}`, values);
  }
  return result;
}
