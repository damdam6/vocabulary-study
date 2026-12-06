/**
 * GET/POST /authorize — OAuth 인가 엔드포인트(애플리케이션 몫). GET은 요청을 검증하고 승인
 * 화면을 띄우며, POST는 voca 비밀번호로 프로필을 확인한 뒤 grant를 만든다. 비밀번호 확인은
 * vocabulary-study의 내부 진입점이 하므로 이 Worker는 프로필 비밀번호를 갖지 않는다.
 *
 * 승인 handle은 브라우저에 묶인 1회용 값이라, 비밀번호가 틀리면 소비하지 않고 같은 handle로
 * 화면을 다시 보여준다. 인가 요청 자체는 서버 저장본을 쓰므로 폼으로 위조할 수 없다.
 */

import { AuthorizationError, CimdFetchError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { pageHeaders, renderConsentPage, renderErrorPage } from "./consentPage.ts";
import { SCOPE, type AuthProps, type McpEnv } from "./env.ts";

export async function handleAuthorize(request: Request, env: McpEnv, oauth: OAuthHelpers): Promise<Response> {
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      // describeConsent를 먼저 — 클라이언트 조회가 실패하면 KV에 아무것도 남기지 않는다.
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return new Response(renderConsentPage(details, consent.handle), {
        headers: pageHeaders(consent.headers, authRequest.redirectUri),
      });
    }
    if (request.method === "POST") {
      return await submitConsent(request, env, oauth);
    }
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message = error instanceof AuthorizationError
        ? `연결 요청이 올바르지 않거나 만료되었습니다. (${error.description ?? error.code})`
        : "이 앱의 정보를 확인할 수 없습니다.";
      return new Response(renderErrorPage(message), { status: 400, headers: pageHeaders() });
    }
    throw error;
  }
}

async function submitConsent(request: Request, env: McpEnv, oauth: OAuthHelpers): Promise<Response> {
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");

  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }

  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!(await env.LOGIN_LIMITER.limit({ key: `authorize:${ip}` })).success) {
    return redisplay(request, oauth, handle, "시도가 너무 많습니다. 1분 뒤 다시 시도하세요.", 429);
  }

  const password = String(form.get("password") ?? "");
  const profile = password ? await env.VOCA.authenticate(password) : null;
  if (!profile) {
    return redisplay(request, oauth, handle, "비밀번호가 맞지 않습니다.", 401);
  }

  const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
  const props: AuthProps = {
    profileId: profile.id,
    profileName: profile.name,
    contentType: profile.contentType,
    credentialTag: profile.credentialTag,
  };
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request, // 폼이 아니라 저장소에서 꺼낸 인가 요청
    userId: oauthUserId(profile.id),
    metadata: { profileName: profile.name },
    scope: approved.request.scope,
    props,
  });
  approved.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

/**
 * 라이브러리는 userId를 토큰(`userId:grantId:secret`)과 KV 키에 넣어 ":"를 거절한다. 프로필 ID에는
 * 그런 제약이 없으므로 UTF-8 hex로 바꿔 넘긴다. 프로필은 props로 찾으니 되돌릴 일은 없다.
 */
function oauthUserId(profileId: string): string {
  return Array.from(new TextEncoder().encode(profileId), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** POST URL에 원래 인가 요청의 쿼리가 그대로 있으므로 다시 검증해 같은 화면을 그린다. */
async function redisplay(request: Request, oauth: OAuthHelpers, handle: string, error: string, status: number): Promise<Response> {
  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest);
  return new Response(renderConsentPage(details, handle, error), { status, headers: pageHeaders(undefined, authRequest.redirectUri) });
}
