# voca 단어장 MCP 서버

> 작성일: 2026-12-02 · 리뷰 반영: 2026-12-03 · 브랜치: `feat/voca-mcp` · 기준 커밋: `de56348`.
>
> 상태: **구현·수동 배포 완료.** 단위·통합 테스트와 로컬 `wrangler dev` 종단 검증(OAuth 승인 → 토큰 → MCP 호출)을 통과했다. 자동 배포 전환과 실제 시트 테스트 절차는 §6에 있다.

채팅에서 만든 단어 목록이나 첨부한 표를 MCP 클라이언트가 voca 단어장의 특정 탭에 등록한다. MCP 서버는 별도 Worker(`voca-mcp`)로 배포하고, 시트 쓰기는 기존 `vocabulary-study` Worker의 등록 규칙을 그대로 쓴다. 웹과 MCP의 형식 검증·중복 건너뛰기·학습 기록 보존 규칙은 한 곳에 있다.

## 1. 구조

```mermaid
flowchart TB
    client["MCP 클라이언트 (Claude 등)"]
    web["voca 웹 화면"]
    subgraph cf["Cloudflare Workers"]
        subgraph mcp["voca-mcp"]
            as["OAuth 인가 서버<br/>/authorize · /oauth/token · /oauth/register"]
            rs["MCP 리소스 서버 /mcp<br/>get_vocabulary_context · create_tab · update_tab_settings · register_words"]
        end
        subgraph api["vocabulary-study"]
            pub["공개 fetch /api/* (Bearer 비밀번호)"]
            internal["VocaInternal (내부 RPC 진입점, 공개 URL 없음)"]
            queue["TabWriteQueue (쓰기 직렬화 Durable Object)"]
        end
        kv[("OAUTH_KV")]
    end
    sheets[("프로필별 Google Sheets")]

    client -->|"Streamable HTTP + OAuth 접근 토큰"| rs
    client -->|"승인 화면에서 voca 비밀번호 입력"| as
    as --> kv
    rs --> kv
    as -->|"authenticate(password)"| internal
    rs -->|"Service Binding RPC (grant: 프로필 ID + 비밀번호 증표)"| internal
    web --> pub
    pub --> queue
    internal --> queue
    queue -->|"단어: A열 조회 → A~C열 쓰기<br/>_정보: 읽기 → 덧붙이기·문제수 쓰기"| sheets
```

| 결정 | 이유 |
|---|---|
| MCP는 별도 Worker | 웹·API 배포와 독립적으로 배포하고 되돌린다. MCP SDK·OAuth 의존성이 기존 Worker 번들에 들어가지 않는다. |
| 내부 RPC 진입점(`VocaInternal`) | Service Binding의 이름 있는 진입점은 공개 URL로 닿지 않아 신뢰 경계가 된다. MCP Worker는 프로필 비밀번호를 갖지 않고, OAuth 승인 때 받은 grant(프로필 ID + 비밀번호 증표)로 호출한다. 비밀번호를 바꿀 때 고칠 곳은 `PROFILES` 하나이고, 바꾸면 그 프로필의 MCP 연결이 모두 끊긴다. |
| 비밀번호 증표(`credentialTag`) | 승인 때 비밀번호를 `MCP_GRANT_SECRET`으로 HMAC한 값을 grant에 넣고, 토큰 검증·갱신과 모든 내부 RPC에서 현재 비밀번호로 다시 계산해 대조한다. 비밀번호 변경이 별도 조작 없이 연결 폐기가 된다. 키 없는 해시는 토큰을 가진 쪽이 약한 비밀번호를 오프라인으로 맞힐 수 있어 쓰지 않고, 프로필별 버전 번호는 바꾸는 걸 잊기 쉬워 쓰지 않았다. |
| 승인 화면에서 voca 비밀번호로 로그인 | 이 앱에는 사용자 계정이 없고 비밀번호가 곧 프로필이다. 승인 때 고른 프로필을 grant에 저장하므로 사용자↔프로필 매핑 표가 따로 없다. |
| 한 Worker가 인가 서버 + 리소스 서버 | `@cloudflare/workers-oauth-provider`의 역할 분리 API(`OAuthAuthorizationServer`·`OAuthResourceServer`)를 같은 Worker에서 쓴다. 발급자·리소스 URL은 요청 origin에서 만들어 workers.dev·사용자 도메인·`wrangler dev`가 설정 없이 동작한다. |
| 쓰기 직렬화(`TabWriteQueue`) | 등록은 A열을 읽고 다음 빈 행을 계산해 쓴다. 같은 탭에 동시 요청이 들어오면(웹+MCP, 또는 MCP의 병렬 도구 호출) 같은 행을 골라 먼저 쓴 단어가 성공 응답과 함께 사라진다. 탭 설정 저장은 `_정보`의 최신 스냅샷을 읽어 병합한 새 스냅샷을 덧붙이므로, 겹치면 나중 스냅샷이 다른 탭의 변경을 되돌린다. `문제수` 저장은 읽은 뒤 고른 첫 빈 행에 쓰므로 그 사이 덧붙은 탭 설정 행을 덮어쓸 수 있고, `_정보`가 없을 때 겹치면 둘 다 탭을 만들려다 하나가 실패한다. 이름당 하나뿐인 Durable Object 안에서 읽기부터 쓰기까지를 차례로 실행한다 — 단어는 시트·탭마다, `_정보` 쓰기는 시트마다(`worker/lib/writeQueue.ts`). 웹도 같은 큐를 탄다 — 탭 관리 화면, 호환용 `/api/tab-modes`, 문제 수 저장(`/api/settings`)까지. |
| 권한은 `voca:write` 하나 | 사용자가 한 명이고, 승인 화면에 할 수 있는 일을 모두 보여준다. 토큰이 새도 단어·탭을 지울 수 없고 숨김은 되돌릴 수 있다. 권한을 나누면 클라이언트마다 요청 권한을 맞춰야 해서 연결만 번거로워진다. |

## 2. 사용한 MCP 기술 (2026-12 기준)

- **MCP 2026-07-28 명세 / TypeScript SDK v2** (`@modelcontextprotocol/server` 2.4.0): 세션 없는 Streamable HTTP. 이전(2025년) 프로토콜 클라이언트는 SDK의 stateless 호환 경로로 같이 받는다.
- **`createMcpHandler`** (`agents/mcp/server`, `agents` 0.34.1): 요청마다 서버를 새로 만든다. Durable Object 세션(`McpAgent`, 지원 중단)은 쓰지 않는다.
- **OAuth 2.1 + RFC 9728 보호 리소스 메타데이터**: 인증 없는 `/mcp` 요청에 `resource_metadata`를 담은 401을 돌려 클라이언트가 인가 서버를 찾는다.
- **Client ID Metadata Document(CIMD)** 우선, 동적 클라이언트 등록(DCR)은 아직 CIMD를 못 쓰는 클라이언트용으로 함께 연다.
- **도구 메타데이터**: `title`, `annotations`(`readOnlyHint`·`destructiveHint: false`·`idempotentHint`), `outputSchema` + `structuredContent`.
- **프로필별 입력 형식**: 연결 하나가 프로필 하나라, `tools/list`가 그 프로필의 필드만 보여준다(zh: `hanzi/pinyin/meaning` + `acceptPinyinWarnings`, generic: `term/note?/meaning`).

`@modelcontextprotocol/server`·`@modelcontextprotocol/client`·`agents`는 정확한 버전으로 고정한다. `agents`가 SDK 버전을 정확히 요구하므로 올릴 때는 셋을 함께 올린다.

## 3. 도구

| 도구 | 하는 일 | 결과 |
|---|---|---|
| `get_vocabulary_context` | 연결된 프로필 이름·콘텐츠 타입, 단어 필드 안내, 탭 목록(시트 순서)과 탭마다 출제 유형·표시 여부 | 읽기 전용 |
| `create_tab({ name, studyModes?, visible? })` | 새 탭을 맨 위에 만든다(다른 탭과 같은 헤더). 옵션을 주면 바로 저장한다. 있는 이름이면 건드리지 않고 `created: false` | 사용자가 새 탭을 요청했을 때만 |
| `update_tab_settings({ tab, studyModes?, visible?, newName? })` | 탭 관리 화면의 옵션 패널과 같은 항목(출제 유형·표시·이름)을 바꾼다. 준 값만 바꾼다 | 사용자가 요청했을 때만 |
| `register_words({ tab, words, acceptPinyinWarnings? })` | 기존 탭에 단어를 덧붙인다. 탭에 이미 있는 표제어는 건너뛴다 | `added`·`skipped` 표제어 목록과 요약 문장 |

탭 옵션 표기: 출제 유형은 `meaning`(뜻 보기, m1: 표제어를 보고 뜻 떠올리기)·`writing`(쓰기, m2: 뜻을 보고 표제어 입력) 중 하나 이상, 표시는 `visible`(`false`면 홈·학습에서 숨김, 단어와 기록은 유지). 저장은 웹과 같은 `saveTabSettings`·`renameTab`(`worker/routes/tab-manage.ts`)이 하고, `VocaInternal`은 이름으로 탭을 찾은 뒤 쓰기 전에 값 검증과 이름 충돌 확인을 끝내 일부만 반영되는 일을 줄인다. 설정 저장은 웹과 같은 시트별 큐(`_정보`에 쓰는 모든 경로가 함께 쓴다)를 거치고, 웹 탭 관리 화면은 바뀐 탭만 보낸다(서버는 보내지 않은 탭을 그대로 둔다). 그래서 다른 탭에 대한 웹·MCP 변경이 서로를 지우지 않는다. 같은 탭을 동시에 바꾸면 나중 저장이 이긴다. 탭 삭제·순서 변경은 MCP에 두지 않는다(삭제는 학습 기록까지 지운다).

`register_words` 처리 순서:

1. **입력 형식**: 1~240개. 넘으면 스키마 단계에서 거절한다. 도구 설명이 "240개씩 나눠 같은 탭에는 차례로 호출"을 안내한다.
2. **행별 사전 검증**(`mcp/src/words.ts`): 웹 등록 화면과 같은 `shared/registerValidation.ts`로 분류한다. 저장할 수 없는 행(빈 뜻, 입력 안 중복, zh 형식 위반)이 하나라도 있으면 **아무것도 쓰지 않고** 행 번호·사유를 돌려준다. API는 한 행만 틀려도 고정 문구 하나로 거절하므로, 모델이 고쳐 다시 보낼 수 있게 여기서 막는다.
3. **zh 병음 확인**: 사전의 문자별 발음 후보와 **어긋나는** 행이 있으면 쓰지 않고 `status: "needs_review"`를 돌려준다. 병음을 고치거나 사용자 확인 후 `acceptPinyinWarnings: true`로 다시 부른다. 다음자(多音字)가 섞여 자동 확인하지 못한 행은 막지 않는다. 문장 대부분이 여기에 해당해 매번 막으면 확인 플래그가 형식적인 절차가 되기 때문이다.
4. **저장**: `VocaInternal.registerWords` → 웹과 같은 `registerWordsForProfile`(프로필 규칙으로 재검증) → `TabWriteQueue`가 A열 조회·중복 건너뛰기·A~C열 쓰기. D열 이후 학습 기록은 건드리지 않는다. 없는 탭이면 만들지 않고 `create_tab`을 안내한다.
5. **응답 끊김**: RPC가 예외로 끝나면 "결과를 확인하지 못했고, 같은 목록으로 다시 호출하면 이미 들어간 단어는 건너뛰므로 안전하다"고 돌려준다. 별도 조회 도구 없이 재호출로 대조한다.

예: generic 프로필에 `boarding pass`(새 단어)와 `baggage claim`(기존 단어)을 보내면 `공항 탭에 1개 추가. 기존 단어 1개 건너뜀(baggage claim).`

## 4. 인증 흐름

1. 클라이언트가 `/mcp`를 부르면 401과 `/.well-known/oauth-protected-resource/mcp` 위치를 받는다.
2. 인가 서버 메타데이터(`/.well-known/oauth-authorization-server`)를 읽고 CIMD 또는 `/oauth/register`로 클라이언트 ID를 얻는다.
3. 브라우저가 `/authorize` 승인 화면을 연다. 화면은 앱 이름, 검증된 도메인 여부, 토큰이 갈 호스트, 로컬 앱 경고, 허용할 일을 보여준다. 사용자가 voca 비밀번호를 넣고 허용한다.
4. `VocaInternal.authenticate`가 비밀번호로 프로필을 찾으면 grant의 `props`에 `{ profileId, profileName, contentType, credentialTag }`를 저장한다(라이브러리가 토큰으로만 풀리게 암호화). 틀리면 같은 화면을 다시 보여준다. 승인 handle은 브라우저에 묶인 1회용이고, 인가 요청은 폼이 아니라 서버 저장본을 쓴다. 라이브러리의 사용자 ID는 `:`를 받지 않으므로 프로필 ID를 UTF-8 hex로 바꿔 넘긴다.
5. 코드 교환·토큰 갱신 때 `tokenExchangeCallback`이 증표를 확인한다. 맞지 않으면 `invalid_grant`로 답하고 라이브러리가 grant를 지운다.
6. MCP 요청마다 리소스 서버가 토큰을 검증하고 증표를 확인한 뒤(맞지 않으면 401 `invalid_token`), 권한 `voca:write`를 확인하고 그 프로필로 도구 서버를 만든다. 401을 받은 클라이언트는 갱신을 시도하고, 갱신이 5번에서 끊기면 다시 승인을 받는다. 내부 RPC 자체가 실패하면 연결을 끊지 않고 503(`Retry-After: 30`)으로 답한다.

| 항목 | 값 |
|---|---|
| 권한(scope) | `voca:write` 하나 — 탭 조회·만들기·옵션 변경, 단어 추가. 단어 수정·삭제와 탭 삭제 도구는 없다 |
| 접근 토큰 | 1시간 |
| 갱신 | 쓰는 동안 유지, 30일 동안 쓰지 않으면 다시 승인(`refreshTokenIdleTTL`) |
| 비밀번호 변경·프로필 삭제 | 그 프로필의 연결이 다음 요청부터 끊긴다(증표 불일치). `MCP_GRANT_SECRET`을 바꾸면 모든 연결이 끊긴다 |
| 비밀번호 시도 제한 | IP당 분당 10회(`LOGIN_LIMITER`) |
| 승인 화면 보호 | `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `__Host-` 쿠키로 handle을 브라우저에 묶음 |

알려진 한계: 단어 등록이 큐에서 기다리는 사이에 같은 이름의 탭을 지우고 다시 만들면 새 탭에 기록된다(큐 이름이 탭 이름). 지우기만 했다면 시트 읽기가 실패해 다른 곳에 쓰지 않는다.

## 5. 코드 위치

| 경로 | 내용 |
|---|---|
| `mcp/wrangler.jsonc` | `voca-mcp` 설정: `OAUTH_KV`, `VOCA` Service Binding(`entrypoint: "VocaInternal"`), `LOGIN_LIMITER`, `global_fetch_strictly_public` |
| `mcp/src/index.ts` | 라우팅, 인가·리소스 서버 구성, 토큰 검증·갱신 때 증표 확인 |
| `mcp/src/authorize.ts` · `consentPage.ts` | 승인 화면과 비밀번호 확인 |
| `mcp/src/server.ts` · `words.ts` | 도구 정의와 행별 사전 검증 |
| `shared/vocaInternal.ts` | 두 Worker 사이 RPC 계약 |
| `shared/registerValidation.ts` · `pinyinValidation.ts` | 웹·MCP 공용 입력 검증(기존 `src/lib/`에서 이동) |
| `worker/internal.ts` | `VocaInternal` 진입점 |
| `worker/lib/credentialTag.ts` | 비밀번호 증표(HMAC) 만들기·확인 |
| `worker/tabWriteQueue.ts` · `worker/lib/writeQueue.ts` · `worker/lib/appendWords.ts` | 쓰기 직렬화 Durable Object, 큐 입구와 큐 이름(직렬화 범위), 단어 쓰기 구간 |
| `worker/routes/register.ts` · `tabs.ts` · `tab-manage.ts` | `registerWordsForProfile`·`createTabForProfile`·`saveTabSettings`·`renameTab` — HTTP 라우트와 RPC가 공유 |

## 6. 배포와 연결

두 Worker는 **GitHub Actions 한 workflow**(`.github/workflows/deploy-workers.yml`)에서 배포한다. 같은 저장소에 Workers Builds 연결을 하나 더 만드는 방식은 두 빌드가 독립적으로 실행돼 순서를 보장하지 못한다. MCP가 새 RPC 계약을 먼저 요구하면 아직 구버전인 `vocabulary-study` 호출이 실패하므로 쓰지 않는다.

main push마다 workflow가 다음 순서를 지킨다.

1. `.node-version`의 Node.js와 npm 10.9.2로 `npm clean-install`한다.
2. `npm run build`로 타입 검사와 웹·API Worker 빌드를 끝낸다.
3. `npx wrangler deploy`로 RPC 제공자인 `vocabulary-study`를 먼저 배포한다.
4. 앞 단계가 성공한 경우에만 `npx wrangler deploy -c mcp/wrangler.jsonc`로 `voca-mcp`를 배포한다.
5. 두 배포가 모두 성공하면 기존 프로덕션 스모크 workflow를 호출한다.

`production-workers` concurrency queue가 서로 다른 main 커밋도 한 번에 하나씩 처리한다. 따라서 커밋 A의 MCP 배포가 커밋 B의 API 배포 뒤에 끼어 구버전 MCP를 다시 올리는 일도 없다. `vocabulary-study` 배포 뒤 MCP 배포가 실패할 수는 있으므로 RPC 제공자는 적어도 직전 MCP와 호환되게 확장한 뒤, 다음 커밋에서 제거한다.

### 최초 전환 — 저장소 관리자가 할 일

이 환경의 Wrangler OAuth 로그인은 Workers Builds API에 403을 받으므로 다음 항목은 대시보드와 GitHub에서 직접 설정한다. 토큰이나 시크릿 값은 저장소에 넣지 않는다.

1. Cloudflare Dashboard의 **My Profile → API Tokens → Create Token**에서 **Edit Cloudflare Workers** 템플릿으로 토큰을 만든다. Account Resources는 이 두 Worker가 있는 계정 하나로 제한한다. 이 템플릿은 Account Settings Read, Workers Scripts Edit, Workers KV Storage Edit, Workers R2 Storage Edit 권한을 포함한다.
2. 같은 계정의 Workers & Pages Overview에서 **Account ID**를 복사한다.
3. GitHub 저장소의 **Settings → Secrets and variables → Actions → New repository secret**에서 `CLOUDFLARE_API_TOKEN`과 `CLOUDFLARE_ACCOUNT_ID`를 각각 추가한다.
4. Cloudflare Dashboard에서 **Workers & Pages → vocabulary-study → Settings → Builds**로 가서 production **Deploy command**를 `npx wrangler deploy`에서 `npx wrangler versions upload`로 바꾼다. Build command(`npm run build`)와 Preview command(`npx wrangler versions upload`)는 유지한다. 이 변경으로 기존 Builds의 빌드·미리보기는 남고 활성 프로덕션 배포만 중복되지 않는다. 이 단계를 이 PR merge 전에 끝낸다.
5. **Workers & Pages → vocabulary-study → Settings → Variables and Secrets**에서 런타임 시크릿 `MCP_GRANT_SECRET`이 이미 있는지 확인한다. 없으면 32자 이상의 무작위 값으로 추가한다. 이 값은 GitHub Actions에 넣지 않는다. Wrangler 배포는 기존 런타임 시크릿을 삭제하지 않는다. 값을 바꾸면 모든 MCP 연결이 끊긴다.
6. PR을 main에 merge한 뒤 GitHub **Actions → Deploy Workers**에서 `vocabulary-study`, `voca-mcp`, Smoke Test가 차례로 성공했는지 확인한다.

### 리소스와 npm 버전

`OAUTH_KV`는 첫 수동 배포에서 자동 생성된 `voca-mcp-oauth-kv` namespace(ID `f99effd95a1b4b159c815d56b12c7876`)를 쓴다. Wrangler 자동 프로비저닝은 이후 배포에서도 Worker에 연결된 namespace를 재사용하지만 CI에서는 생성 ID를 저장소에 다시 기록하지 않는다. `mcp/wrangler.jsonc`에 기존 ID를 명시해 CI가 이 namespace를 사용한다는 점을 결정적으로 만들었다. namespace ID는 비밀이 아니다.

CI의 npm은 10.9.2다(배포 workflow와 Workers Builds 모두). `packageManager`와 npm engine에도 10.9.2를 적었지만 강제하지는 않는다 — 로컬 npm 11에서도 설치는 되고 `EBADENGINE` 경고만 나온다. 의존성을 바꿀 때는 lock 파일을 npm 10.9.2로 만든다(`npx npm@10.9.2 install`). npm 11이 쓴 lock 파일은 npm 10의 `npm clean-install`에서 거부될 수 있는데(#223), PR마다 도는 Workers Builds 미리보기 빌드가 npm 10.9.2로 설치하므로 머지 전에 설치 단계 실패로 드러난다.

### 연결과 배포 후 확인

1. MCP 클라이언트에 `https://voca-mcp.<계정 서브도메인>.workers.dev/mcp`를 원격 서버로 추가한다. 승인 화면에서 voca 비밀번호를 넣는다.
2. `create_tab`으로 테스트 탭 생성 → 단어 등록 → 같은 입력 재등록(추가 0건 확인) → `update_tab_settings`로 출제 유형·표시 변경 → 웹 탭 관리 화면에 같은 옵션이 보이는지, 단어와 학습 기록이 그대로인지 확인한다. 끝나면 탭 관리 화면에서 테스트 탭을 지운다.

사용자 도메인을 붙이면 `mcp/src/index.ts`의 `createMcpHandler` 옵션에 `allowedHostnames`를 추가해야 한다(기본값은 workers.dev와 localhost만 허용).

## 7. 검증

- 단위·통합: `npm test`
  - `worker/internal.test.ts`: RPC 계약, grant 확인(위조 증표·없는 프로필·비밀번호 변경·키 교체), 탭 옵션 저장·이름 변경·충돌, 동시 등록 직렬화, 웹·MCP 동시 탭 설정 저장, 옛 경로(`/api/tab-modes`·`/api/settings`)와 MCP의 동시 `_정보` 쓰기(`_정보`가 없을 때·있을 때). 동시성 테스트는 각 경로에서 큐를 빼면 실패하는 것을 확인했다.
  - `worker/lib/credentialTag.test.ts`: 증표 생성·대조, 형식 오류, 키 누락 시 실패.
  - `mcp/src/index.test.ts`: Worker 진입점으로 OAuth 전체 흐름 — `/mcp` 보호, 승인 화면(틀린 비밀번호 재표시, handle 1회용, 거부), 코드 교환·갱신, 승인한 프로필로 도구 호출, `:`가 든 프로필 ID, 비밀번호 변경 시 401·`invalid_grant`·grant 삭제, 내부 RPC 장애 시 503. 증표 확인·사용자 ID 인코딩을 각각 빼면 실패하는 것을 확인했다.
  - `mcp/src/server.test.ts`: 실제 MCP 클라이언트로 `createMcpHandler`를 거쳐 도구 호출, 프로필별 입력 형식, 탭 옵션 변환, 행별 오류, 병음 확인, 재호출 멱등성, RPC에 grant만 넘기는지.
- 타입: `npx tsc -b` — `tsconfig.mcp.json`이 MCP Worker를 검사한다.
- 로컬 종단: `npm run build` 후 `npx wrangler dev -c mcp/wrangler.jsonc -c dist/vocabulary_study/wrangler.json`로 두 Worker를 함께 띄우고, 메타데이터 → DCR → 승인(틀린/맞는 비밀번호, 거부, handle 재사용 차단) → 토큰·갱신 → `tools/list`·도구 호출까지 확인했다(가짜 프로필, 시트 미접속). 리뷰 반영 후 `:`가 든 프로필 ID와 `MCP_GRANT_SECRET`으로 다시 돌려, workerd에서 증표가 RPC를 거쳐 확인되는 것까지 봤다.
