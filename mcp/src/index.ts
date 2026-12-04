/**
 * voca-mcp Worker 진입점. 한 Worker가 두 역할을 맡는다.
 * - OAuth 인가 서버: 메타데이터·토큰·클라이언트 등록(라이브러리)과 /authorize 승인 화면(authorize.ts)
 * - MCP 리소스 서버: /mcp — 토큰을 검증하고 연결된 프로필로 도구 서버를 만든다(server.ts)
 *
 * 토큰 검증과 코드 교환·갱신 때마다 grant의 비밀번호 증표를 VocaInternal에 확인한다. 승인 뒤
 * 프로필 비밀번호가 바뀌었으면 액세스 토큰은 401, 갱신은 invalid_grant(라이브러리가 grant를
 * 지운다)로 끊겨 클라이언트가 다시 승인을 받는다.
 *
 * 발급자와 리소스 URL은 요청이 들어온 origin에서 만든다. workers.dev, 사용자 도메인, wrangler dev
 * (http://localhost)가 설정 없이 같은 코드로 동작한다.
 */

import { OAuthAuthorizationServer, OAuthError, OAuthResourceServer, insufficientScope } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { handleAuthorize } from "./authorize.ts";
import { SCOPE, grantOf, type AuthProps, type McpEnv } from "./env.ts";
import { createVocaServer } from "./server.ts";

const MCP_PATH = "/mcp";
const REVOKED = "The voca password changed or the profile was removed since this client was authorized. Authorize it again.";

/**
 * grant가 아직 유효한지. 내부 RPC 자체가 실패하면 판단하지 않고 일시 오류(503)로 답해 연결을 끊지 않는다.
 * props가 AuthProps 모양이 아니면(증표가 없는 grant 등) VocaInternal이 false를 돌려준다.
 */
async function grantStillValid(env: McpEnv, props: AuthProps): Promise<boolean> {
  try {
    return await env.VOCA.verifyGrant(grantOf(props));
  } catch (error) {
    console.error("[voca-mcp] verifyGrant failed", error instanceof Error ? error.message : String(error));
    throw new OAuthError("temporarily_unavailable", {
      description: "The vocabulary service is unavailable. Try again shortly.",
      statusCode: 503,
      headers: { "Retry-After": "30" },
    });
  }
}

interface OAuthRoles {
  authorizationServer: OAuthAuthorizationServer<McpEnv>;
  resourceServer: OAuthResourceServer<McpEnv, AuthProps>;
}

const rolesByOrigin = new Map<string, OAuthRoles>();

export function oauthRoles(origin: string): OAuthRoles {
  let roles = rolesByOrigin.get(origin);
  if (roles) return roles;

  const resource = `${origin}${MCP_PATH}`;
  const authorizationServer = new OAuthAuthorizationServer<McpEnv>({
    issuer: origin,
    resources: [resource],
    scopesSupported: [SCOPE],
    // MCP 2026-07-28은 Client ID Metadata Document를 권장한다. 동적 등록은 아직 CIMD를 못 쓰는 클라이언트용.
    clientIdMetadataDocumentEnabled: true,
    clientRegistrationEndpoint: "/oauth/register",
    // 쓰는 동안은 연결이 유지되고, 30일 동안 쓰지 않거나 비밀번호가 바뀌면 다시 승인한다.
    refreshTokenIdleTTL: 30 * 24 * 60 * 60,
    tokenExchangeCallback: async ({ props, env }) => {
      if (!(await grantStillValid(env, props as AuthProps))) throw new OAuthError("invalid_grant", { description: REVOKED });
    },
  });
  const resourceServer = new OAuthResourceServer<McpEnv, AuthProps>({
    resourceMetadata: {
      resource,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      resource_name: "voca 단어장",
    },
    requiredScopes: [SCOPE],
    validateToken: (env) => async (tokenResource, token) => {
      const validated = await authorizationServer.validateToken<AuthProps>(tokenResource, token, env);
      // 액세스 토큰은 만료(1시간)까지 살아 있으므로 요청마다 증표를 확인한다.
      if (validated && !(await grantStillValid(env, validated.props))) throw new OAuthError("invalid_token", { description: REVOKED });
      return validated;
    },
    handler: {
      fetch(request, env, ctx) {
        // requiredScopes는 광고만 한다 — 실제 확인은 여기서.
        if (!ctx.auth.scope.includes(SCOPE)) return insufficientScope(ctx.auth, [SCOPE]);
        const props = ctx.props;
        return createMcpHandler(() => createVocaServer(env.VOCA, props), { route: MCP_PATH })(request, env, ctx);
      },
    },
  });
  roles = { authorizationServer, resourceServer };
  rolesByOrigin.set(origin, roles);
  return roles;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { authorizationServer, resourceServer } = oauthRoles(url.origin);

    if (url.pathname === "/authorize") {
      return handleAuthorize(request, env, authorizationServer.getOAuthApi(env));
    }
    if (
      url.pathname === MCP_PATH ||
      url.pathname.startsWith(`${MCP_PATH}/`) ||
      url.pathname.startsWith("/.well-known/oauth-protected-resource")
    ) {
      return resourceServer.fetch(request, env, ctx);
    }
    if (url.pathname === "/" && request.method === "GET") {
      return new Response(`voca MCP 서버입니다. MCP 클라이언트에 ${url.origin}${MCP_PATH} 를 원격 서버로 추가하세요.\n`, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    // 메타데이터(/.well-known/oauth-authorization-server), 토큰, 폐기, 동적 등록
    return authorizationServer.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<McpEnv>;
