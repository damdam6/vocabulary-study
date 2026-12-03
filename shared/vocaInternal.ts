/**
 * vocabulary-study Worker의 내부 RPC 진입점(`VocaInternal`, worker/internal.ts) 계약.
 * MCP Worker(mcp/)가 Service Binding으로 호출한다. 공개 URL로는 닿지 않으므로 비밀번호 대신
 * OAuth 승인 때 받은 `VocaGrant`로 호출하고, 프로필 비밀번호·시트 ID는 이 경계를 넘지 않는다.
 */

import type { ContentType, RegistrationWord } from "./registration.ts";
import type { StudyMode } from "./studyModes.ts";

export interface InternalProfile {
  id: string;
  name: string;
  contentType: ContentType;
}

/** 비밀번호로 확인한 프로필과, 그 비밀번호에 묶인 증표. 승인 화면이 받아 grant에 저장한다. */
export interface AuthenticatedProfile extends InternalProfile {
  credentialTag: string;
}

/**
 * MCP 연결(OAuth grant)이 들고 다니는 프로필 자격. `credentialTag`는 승인 때의 프로필 비밀번호를
 * API Worker만 아는 키로 HMAC한 값이라, 비밀번호가 바뀌거나 프로필이 사라지면 맞지 않아 모든
 * 호출이 `grant_revoked`로 실패한다(worker/lib/credentialTag.ts).
 */
export interface VocaGrant {
  profileId: string;
  credentialTag: string;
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
  /** 프로필이 없어졌거나 승인 뒤 비밀번호가 바뀌었다 — 다시 승인해야 한다. */
  | "grant_revoked"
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
  /** 비밀번호에 맞는 프로필과 증표. 없으면 null. MCP 연결 승인 화면이 쓴다. */
  authenticate(password: string): Promise<AuthenticatedProfile | null>;
  /** grant가 아직 유효한지 — 토큰 검증·갱신 때 MCP Worker가 확인한다. */
  verifyGrant(grant: VocaGrant): Promise<boolean>;
  getContext(grant: VocaGrant): Promise<InternalResult<VocaContext>>;
  createTab(grant: VocaGrant, name: string): Promise<InternalResult<{ name: string; created: boolean }>>;
  /** tab은 현재 이름. 바뀐 뒤의 탭 상태를 돌려준다. */
  updateTabSettings(grant: VocaGrant, tab: string, change: TabSettingsChange): Promise<InternalResult<{ tab: InternalTab }>>;
  /** words는 운반자 형식(hanzi/pinyin/meaning). 탭이 없으면 tab_not_found로 실패한다. */
  registerWords(grant: VocaGrant, tab: string, words: RegistrationWord[]): Promise<InternalResult<VocaRegisterResult>>;
}
