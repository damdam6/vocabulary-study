/**
 * vocabulary-study Worker의 내부 RPC 진입점(`VocaInternal`, worker/internal.ts) 계약.
 * MCP Worker(mcp/)가 Service Binding으로 호출한다. 공개 URL로는 닿지 않으므로 비밀번호 대신
 * 프로필 ID로 호출하고, 프로필 비밀번호·시트 ID는 이 경계를 넘지 않는다.
 */

import type { ContentType, RegistrationWord } from "./registration.ts";
import type { StudyMode } from "./studyModes.ts";

export interface InternalProfile {
  id: string;
  name: string;
  contentType: ContentType;
}

export interface InternalTab {
  name: string;
  /** 출제 유형 — m1 뜻 보기, m2 쓰기. 따로 정하지 않은 탭은 프로필 기본값. */
  modes: StudyMode[];
  /** 탭 관리 화면에서 숨긴 탭(홈·학습 목록에서 빠짐). 단어와 기록은 남고 등록도 가능하다. */
  disabled: boolean;
}

/** 탭 관리 화면의 옵션 패널과 같은 항목. 준 값만 바꾼다. */
export interface TabSettingsChange {
  modes?: StudyMode[];
  disabled?: boolean;
  /** 새 이름. 단어·기록·설정은 탭 ID에 묶여 그대로 따라간다. */
  name?: string;
}

export type InternalErrorCode =
  | "profile_not_found"
  | "invalid_body"
  | "invalid_tab"
  | "invalid_words"
  | "invalid_settings"
  | "tab_not_found"
  /** 같은 이름의 탭이 이미 있거나, 그 사이 탭 구성이 바뀌었다. */
  | "conflict";

export type InternalResult<T> = ({ ok: true } & T) | { ok: false; code: InternalErrorCode; error: string };

export interface VocaContext {
  profile: InternalProfile;
  /** 시트 순서의 학습 탭(`_` 접두 탭 제외). */
  tabs: InternalTab[];
}

export interface VocaRegisterResult {
  tab: string;
  added: RegistrationWord[];
  skipped: string[];
}

export interface VocaInternalApi {
  /** 비밀번호에 맞는 프로필. 없으면 null. MCP 연결 승인 화면이 쓴다. */
  authenticate(password: string): Promise<InternalProfile | null>;
  getContext(profileId: string): Promise<InternalResult<VocaContext>>;
  createTab(profileId: string, name: string): Promise<InternalResult<{ name: string; created: boolean }>>;
  /** tab은 현재 이름. 바뀐 뒤의 탭 상태를 돌려준다. */
  updateTabSettings(profileId: string, tab: string, change: TabSettingsChange): Promise<InternalResult<{ tab: InternalTab }>>;
  /** words는 운반자 형식(hanzi/pinyin/meaning). 탭이 없으면 tab_not_found로 실패한다. */
  registerWords(profileId: string, tab: string, words: RegistrationWord[]): Promise<InternalResult<VocaRegisterResult>>;
}
