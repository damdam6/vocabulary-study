/**
 * 시트 쓰기 직렬화 큐(TabWriteQueue Durable Object, worker/tabWriteQueue.ts)로 들어가는 입구.
 * 큐 클래스는 실제 쓰기 함수를 import하므로, 그 함수가 있는 라우트가 큐 클래스를 import하면
 * 순환이 생긴다. 그래서 바인딩만 쓰는 입구를 이 모듈에 따로 둔다.
 *
 * 큐 이름이 곧 직렬화 범위다(이름마다 인스턴스가 하나).
 * - 단어 등록: 시트·탭마다 — A열 읽기부터 새 행 쓰기까지.
 * - `_정보` 쓰기: 시트마다 — 탭 설정 스냅샷 읽기·병합·덧붙이기, `문제수` 행 쓰기, `_정보` 탭 생성.
 *   웹 탭 관리 화면, MCP(update_tab_settings), 옛 /api/tab-modes, /api/settings가 같은 큐를 쓴다.
 * 탭 이름이 바뀌는 순간과 겹치는 등록은 다루지 않는다(바뀐 이름의 탭을 못 찾아 실패할 뿐 다른 탭에 쓰지 않는다).
 */

import type { TabManageOutcome } from "../routes/tab-manage.ts";
import type { TabModesEntry, TabModesOutcome } from "../routes/tab-modes.ts";
import type { ContentType, Profile } from "./profiles.ts";
import type { PartitionResult, RegisterWord } from "./register.ts";

export function appendWordsSerialized(
  env: Env,
  sheetId: string,
  tab: string,
  words: RegisterWord[],
  contentType: ContentType,
): Promise<PartitionResult> {
  return env.TAB_WRITE_QUEUE.getByName(`words\n${sheetId}\n${tab}`).appendNewWords(sheetId, tab, words, contentType);
}

export function saveTabSettingsSerialized(env: Env, profile: Profile, body: Record<string, unknown>): Promise<TabManageOutcome> {
  return settingsQueue(env, profile).saveTabSettings(profile, body);
}

export function saveTabModesSerialized(env: Env, profile: Profile, entries: TabModesEntry[]): Promise<TabModesOutcome> {
  return settingsQueue(env, profile).saveTabModes(profile, entries);
}

export function saveSessionLimitSerialized(env: Env, profile: Profile, sessionLimit: number): Promise<void> {
  return settingsQueue(env, profile).saveSessionLimit(profile, sessionLimit);
}

/** `_정보`는 시트마다 하나라 프로필이 달라도 같은 시트면 같은 큐다. */
function settingsQueue(env: Env, profile: Profile) {
  return env.TAB_WRITE_QUEUE.getByName(`settings\n${profile.sheetId}`);
}
