/**
 * 같은 시트·탭의 단어 등록을 한 번에 하나씩 실행하는 Durable Object.
 *
 * 등록은 A열을 읽고 다음 빈 행을 계산한 뒤 그 범위에 쓴다. 웹과 MCP, 또는 MCP의 병렬 도구
 * 호출이 같은 탭에 동시에 들어오면 두 요청이 같은 행을 골라 먼저 쓴 단어가 성공 응답과 함께
 * 사라진다. 시트·탭 이름마다 인스턴스가 하나뿐인 Durable Object 안에서 작업을 앞 작업 뒤에
 * 이어 붙여, 중복 조회부터 쓰기 완료까지를 직렬화한다.
 *
 * Durable Object의 입력 게이트는 저장소 작업만 막고 외부 fetch(Sheets API)를 기다리는 동안은
 * 다른 요청을 들여보내므로, 직렬화는 아래 Promise 체인이 맡는다.
 */

import { DurableObject } from "cloudflare:workers";
import { appendNewWords } from "./lib/appendWords.ts";
import type { PartitionResult, RegisterWord } from "./lib/register.ts";
import type { ContentType } from "./lib/profiles.ts";

export class TabWriteQueue extends DurableObject<Env> {
  #tail: Promise<unknown> = Promise.resolve();

  appendNewWords(sheetId: string, tab: string, words: RegisterWord[], contentType: ContentType): Promise<PartitionResult> {
    const run = this.#tail.then(() => appendNewWords(this.env, sheetId, tab, words, contentType));
    // 앞 작업의 실패가 뒤 작업을 막지 않게 체인에는 결과와 무관한 꼬리만 남긴다.
    this.#tail = run.catch(() => undefined);
    return run;
  }
}

/** 시트·탭 키로 큐를 골라 쓰기 구간을 실행한다. 탭 이름 변경과 겹치는 경우는 다루지 않는다. */
export function appendWordsSerialized(
  env: Env,
  sheetId: string,
  tab: string,
  words: RegisterWord[],
  contentType: ContentType,
): Promise<PartitionResult> {
  return env.TAB_WRITE_QUEUE.getByName(`${sheetId}\n${tab}`).appendNewWords(sheetId, tab, words, contentType);
}
