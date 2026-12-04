import type { ContentType } from "../../shared/registration.ts";
import type { VocaGrant, VocaInternalApi } from "../../shared/vocaInternal.ts";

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
  /** 승인 때 비밀번호의 증표(VocaInternal이 만든 HMAC). 비밀번호가 바뀌면 맞지 않아 연결이 끊긴다. */
  credentialTag: string;
}

/** 내부 RPC에 넘기는 자격 — props에서 프로필 ID와 증표만. */
export function grantOf(props: AuthProps): VocaGrant {
  return { profileId: props.profileId, credentialTag: props.credentialTag };
}

/** 이 서버가 발급하는 유일한 권한 — 탭 조회·만들기·옵션 변경, 단어 추가. 단어 수정·삭제와 탭 삭제는 없다. */
export const SCOPE = "voca:write";
