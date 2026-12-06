/**
 * MCP 연결 승인 화면. MCP 인가 명세가 요구하는 항목(클라이언트 이름, 검증된 도메인 여부,
 * 토큰이 전달될 호스트, 로컬 앱 경고, 부여할 권한)을 보여주고 voca 비밀번호로 프로필을 고른다.
 * 클라이언트 이름·도메인은 클라이언트가 정한 값이라 모두 이스케이프한다.
 */

import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/**
 * 화면을 다른 사이트의 iframe에 넣지 못하게 하고 캐시하지 않는다.
 * 승인 화면이면 redirectUri(검증된 클라이언트 콜백)를 넘긴다 — 폼은 이 서버로 제출되지만 서버가
 * 그 콜백으로 302 하고, 브라우저는 form-action을 이 리다이렉트에도 적용하므로 'self'만 두면
 * 승인해도 코드가 클라이언트에 닿지 않는다(Chrome).
 */
export function pageHeaders(headers = new Headers(), redirectUri?: string): Headers {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Frame-Options", "DENY");
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; form-action ${formActionSources(redirectUri)}; frame-ancestors 'none'`,
  );
  headers.set("Referrer-Policy", "no-referrer");
  return headers;
}

/** 콜백의 출처. URL이 만든 값이라 공백·`;`가 없어 정책을 깨지 못한다. 사용자 지정 스킴(cursor: 등)은 출처가 없어 스킴으로 허용한다. */
export function formActionSources(redirectUri?: string): string {
  if (!redirectUri || !URL.canParse(redirectUri)) return "'self'";
  const url = new URL(redirectUri);
  return `'self' ${url.origin === "null" ? url.protocol : url.origin}`;
}

const STYLE = `
body{font-family:system-ui,-apple-system,"Apple SD Gothic Neo",sans-serif;background:#f5f5f4;color:#1c1917;margin:0;padding:24px}
main{max-width:420px;margin:40px auto;background:#fff;border-radius:12px;padding:28px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
h1{font-size:1.25rem;margin:0 0 16px}
p,li{line-height:1.5;font-size:.95rem}
ul{padding-left:20px}
.warn{background:#fef3c7;border-radius:8px;padding:10px 12px}
.error{background:#fee2e2;border-radius:8px;padding:10px 12px;color:#991b1b}
label{display:block;font-weight:600;margin:16px 0 6px}
input[type=password]{width:100%;box-sizing:border-box;padding:10px;border:1px solid #d6d3d1;border-radius:8px;font-size:1rem}
.buttons{display:flex;gap:8px;margin-top:20px}
button{flex:1;padding:10px;border-radius:8px;border:1px solid #d6d3d1;background:#fff;font-size:1rem;cursor:pointer}
button[value=approve]{background:#1c1917;color:#fff;border-color:#1c1917}
`;

export function renderConsentPage(details: ConsentDescription, handle: string, error?: string): string {
  const name = escapeHtml(details.clientName);
  const origin = details.clientDomain
    ? `<strong>${escapeHtml(details.clientDomain)}</strong>에서 게시한 앱입니다.`
    : "스스로 등록한 앱이라 이름이 확인되지 않았습니다.";
  const loopback = details.redirectIsLoopback
    ? `<p class="warn">이 컴퓨터의 앱으로 권한을 보냅니다. 방금 그 앱에서 연결을 시작한 경우에만 계속하세요.</p>`
    : "";
  return `<!doctype html>
<html lang="ko">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${name} 연결 승인 — voca</title>
<style>${STYLE}</style>
<main>
<h1>${name}을(를) voca 단어장에 연결할까요?</h1>
<p>${origin} 권한은 <strong>${escapeHtml(details.redirectHost)}</strong>(으)로 전달됩니다.</p>
${loopback}
<p>허용하면 이 앱이 할 수 있는 일:</p>
<ul>
<li>단어장 탭 목록과 탭 옵션 보기</li>
<li>새 탭 만들기, 탭 옵션(출제 유형·표시·이름) 바꾸기</li>
<li>탭에 단어 추가</li>
</ul>
<p>기존 단어와 학습 기록은 수정하거나 지우지 않고, 탭을 삭제하지도 않습니다.</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
<form method="post">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<label for="password">voca 비밀번호</label>
<input id="password" type="password" name="password" autocomplete="current-password" required autofocus>
<p>비밀번호로 연결할 단어장 프로필이 정해집니다.</p>
<div class="buttons">
<button type="submit" name="decision" value="deny" formnovalidate>거부</button>
<button type="submit" name="decision" value="approve">허용</button>
</div>
</form>
</main>
</html>`;
}

export function renderErrorPage(message: string): string {
  return `<!doctype html>
<html lang="ko">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>연결할 수 없음 — voca</title>
<style>${STYLE}</style>
<main>
<h1>연결할 수 없습니다</h1>
<p class="error">${escapeHtml(message)}</p>
<p>MCP 클라이언트에서 연결을 처음부터 다시 시작하세요.</p>
</main>
</html>`;
}
