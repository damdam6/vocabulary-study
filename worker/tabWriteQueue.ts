/**
 * 같은 시트에 대한 읽고-고치고-쓰는 작업을 한 번에 하나씩 실행하는 Durable Object.
 * 입구와 큐 이름(직렬화 범위)은 worker/lib/writeQueue.ts에 있다.
 *
 * - 단어 등록은 A열을 읽고 다음 빈 행을 계산한 뒤 그 범위에 쓴다. 웹과 MCP, 또는 MCP의 병렬
 *   도구 호출이 같은 탭에 동시에 들어오면 두 요청이 같은 행을 골라 먼저 쓴 단어가 성공 응답과
 *   함께 사라진다.
 * - 탭 설정 저장은 `_정보`의 최신 스냅샷을 읽어 병합한 새 스냅샷을 덧붙인다. 두 저장이 겹치면
 *   나중 스냅샷이 먼저 저장된 다른 탭의 변경을 되돌린다. `문제수` 저장은 읽은 뒤 첫 빈 행을 골라
 *   쓰므로, 그 사이 덧붙은 탭 설정 행을 덮어쓸 수 있다. `_정보`가 없을 때 겹치면 둘 다 탭을 만들려다
 *   하나가 실패한다.
 *
 * 이름마다 인스턴스가 하나뿐인 Durable Object 안에서 작업을 앞 작업 뒤에 이어 붙여 직렬화한다.
 * Durable Object의 입력 게이트는 저장소 작업만 막고 외부 fetch(Sheets API)를 기다리는 동안은
 * 다른 요청을 들여보내므로, 직렬화는 아래 Promise 체인이 맡는다.
 */

import { DurableObject } from "cloudflare:workers";
import { appendNewWords } from "./lib/appendWords.ts";
import type { ContentType, Profile } from "./lib/profiles.ts";
import type { PartitionResult, RegisterWord } from "./lib/register.ts";
import { writeSessionLimit } from "./routes/settings.ts";
import { saveTabSettings, type TabManageOutcome } from "./routes/tab-manage.ts";
import { saveTabModes, type TabModesEntry, type TabModesOutcome } from "./routes/tab-modes.ts";

export class TabWriteQueue extends DurableObject<Env> {
  #tail: Promise<unknown> = Promise.resolve();

  appendNewWords(sheetId: string, tab: string, words: RegisterWord[], contentType: ContentType): Promise<PartitionResult> {
    return this.#enqueue(() => appendNewWords(this.env, sheetId, tab, words, contentType));
  }

  saveTabSettings(profile: Profile, body: Record<string, unknown>): Promise<TabManageOutcome> {
    return this.#enqueue(() => saveTabSettings(this.env, profile, body));
  }

  saveTabModes(profile: Profile, entries: TabModesEntry[]): Promise<TabModesOutcome> {
    return this.#enqueue(() => saveTabModes(this.env, profile, entries));
  }

  saveSessionLimit(profile: Profile, sessionLimit: number): Promise<void> {
    return this.#enqueue(() => writeSessionLimit(this.env, profile, sessionLimit));
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(task);
    // 앞 작업의 실패가 뒤 작업을 막지 않게 체인에는 결과와 무관한 꼬리만 남긴다.
    this.#tail = run.catch(() => undefined);
    return run;
  }
}
