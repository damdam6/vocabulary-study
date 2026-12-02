import type { ContentType } from "../../shared/registration.ts";
import type { VocaInternalApi } from "../../shared/vocaInternal.ts";

/**
 * 생성 타입(worker-configuration.d.ts)의 VOCA는 대상 진입점을 모르는 `Service`라,
 * vocabulary-study의 VocaInternal 계약(shared/vocaInternal.ts)으로 좁혀 쓴다.
 */
export type McpEnv = Omit<Env, "VOCA"> & { VOCA: VocaInternalApi };

/** OAuth 승인 때 grant에 저장하는 값. 토큰을 가진 쪽만 복호화할 수 있게 라이브러리가 암호화한다. */
export interface AuthProps {
  profileId: string;
  profileName: string;
  contentType: ContentType;
}

/** 이 서버가 발급하는 유일한 권한 — 탭 조회·만들기·옵션 변경, 단어 추가. 단어 수정·삭제와 탭 삭제는 없다. */
export const SCOPE = "voca:write";
