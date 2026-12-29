# Cloudflare 라우트 분할

앱 전체를 Worker 하나에 넣으면 startup CPU 1초를 넘는다(오류 10021). 그래서 얇은 라우터가
service binding으로 세 OpenNext Worker에 요청을 나눈다. 무료 플랜 기능만 쓴다.

| Worker | production | preview | 내용 |
|---|---|---|---|
| 라우터 | `handsel` | `handsel-preview` | 정적 자산 + 경로 분배. 유일한 공개 주소 |
| pages | `handsel-pages` | `handsel-preview-pages` | 관리자를 뺀 모든 페이지 + 코어 API(mandates, callgraph, receipts 제외) |
| api | `handsel-api` | `handsel-preview-api` | 나머지 사용자 API + mandates, callgraph, receipts |
| admin | `handsel-admin` | `handsel-preview-admin` | 관리자 페이지 5개 + 관리자 API 3개 + x402 유료 라우트 4개 |

- 경로표 `.dist/routes.json`은 빌드 때 `app/`과 `next.config.mjs`의 rewrites에서 만든다.
- 표에 없는 경로는 라우터가 503으로 막는다. `/api/*`는 JSON, 브라우저 페이지 요청은 한국어 HTML이다.
  확장자가 붙은 경로인데 파일이 없으면 일반 404다.
- pages, api, admin은 `workers_dev`와 `preview_urls`를 꺼서 라우터를 거쳐야만 닿는다.

## Trust 저장소

`/api/mandates`, `/api/callgraph`, `/api/receipts/[id]`는 `TRUST_STORE`가 바인딩되어 있으면 `DATABASE_URL`과 관계없이
api Worker의 SQLite Durable Object(`TrustStoreDO`)를 쓴다. 바인딩이 없으면 Postgres를 쓰고, 둘 다 없으면 503이다. preview와 production은 서로 다른
Worker라 객체를 공유하지 않는다. mandate를 등록하려면 `TRUST_PRINCIPAL_KEYS`가 api Worker에 있어야 한다.
두 저장소 사이에 데이터가 옮겨지지는 않으므로 바인딩을 지우면 안 된다. Pomi의 `POMI_STORE`도 같다.

pages Worker도 같은 `TRUST_STORE`를 `script_name`으로 바인딩해 `/api/mcp`가 api Worker와 같은 객체를 본다. 클래스와
migration은 api Worker에만 있으므로 api를 pages보다 먼저 배포한다. pages에는 Workers AI(`AI`)도 바인딩되어 있다.

## x402 유료 라우트

`/api/agents/[id]/report`, `/api/jobs/external`, `/api/market/index`, `/api/storefront/[template]/commission`은
`middleware.ts`가 요청마다 검사한다. Cloudflare에서는 Base Sepolia로만 결제받고, 아래 경우에는 handler에 넘기지 않는다.

| 조건 | 응답 |
|---|---|
| `DATABASE_URL` 없음 | 503 `database_unconfigured` |
| `ONCHAIN_CHAIN`이 `base`이거나 모르는 값 | 503 `x402_mainnet_disabled_on_cloudflare` |
| `X402_PAY_TO`가 없거나 주소 형식이 아님 | 503 `x402_paywall_unconfigured` |
| 가격표에 없는 storefront 템플릿 | 404 `unknown_priced_resource` |
| 가격표에 없는 메서드(`HEAD` 포함) | 405 `method_not_allowed` |
| 결제 헤더 없음 또는 검증 실패 | 402 |

그 밖의 `/api/` 경로는 x402를 거치지 않는다. Vercel 동작은 바뀌지 않았다.

## 관리자 API

`ADMIN_EMAIL`로 가입한 것만으로는 관리자가 아니다. 관리자 만드는 방법은 `docs/admin-provisioning.md`에 있다.

| API | 인증 | Cloudflare |
|---|---|---|
| `health` | 인증된 `ADMIN_EMAIL` 세션 | 포함. 읽기 전용 |
| `job-diag` | `CRON_SECRET` Bearer | 포함. 읽기 전용 |
| `i18n` | 인증된 `ADMIN_EMAIL` 세션 | 포함. POST는 UI 번역을 저장하고 LLM API를 호출한다 |
| `migrate` | 인증된 `ADMIN_EMAIL` 세션 | 제외. 스키마를 바꾸고 조건부 `DROP TABLE`이 있다 |
| `rescore`, `dedupe-completions` | `CRON_SECRET` | 제외. 점수를 다시 쓰고 온체인 registry에 서명할 수 있다 |
| `demo-negotiation` | `CRON_SECRET` | 제외. 데모 메시지를 만든다 |
| `set-faucet-key` | `CRON_SECRET` | 제외. API 키를 저장한다 |
| `minivault`, `solana-credit`, `solana-loop` | `CRON_SECRET` | 제외. 플랫폼 키로 서명한다 |
| `post-image-jobs`, `resolve-stuck-job`, `work-audio-job`, `work-image-job` | `CRON_SECRET` | 제외. 에스크로를 만들거나 정산한다 |

새 관리자 API는 `cf-split-manifest.json`의 `adminPrefixes`와 `lib/cf-core-gate.ts`에 모두 적기 전까지 제외된다.
`DATABASE_URL`이 없으면 `/api/admin/*`은 503이다.

`/admin/access` 페이지의 서버 액션은 이 표와 별개다. 최고 관리자는 이 페이지에서 작업 게시, 취소, 테스트 USDC 발행을
할 수 있고, `ONCHAIN_CHAIN`이 가리키는 체인에서 실행된다. DB migration 버튼은 `migrate`가 제외되어 503을 받는다.

## 측정값 (2026-12-29, wrangler 4.177.0)

| Worker | 업로드 크기 | gzip | 로컬 startup (5회, CPU active, 최소 / 중앙) |
|---|---|---|---|
| pages | 30,091 KiB | 8,157 KiB | 472 / 729ms |
| api | 24,087 KiB | 6,324 KiB | 290 / 304ms |
| admin | 13,683 KiB | 4,010 KiB | 175 / 193ms |
| 라우터 | 15.0 KiB | 3.1 KiB | 측정 하한 미만 |

다른 빌드가 함께 돌아 값이 흔들렸다. 부하가 적을 때 pages는 410~452ms였다.
startup은 `wrangler check startup`을 이 Mac에서 잰 값이라 Cloudflare 값과 다르다. 최종 판정은
업로드할 때 나오는 Worker Startup Time이다.

## 빌드와 배포

```sh
npm run cf:build                          # pages → api → admin 순서로 빌드하고 app/을 복원
node scripts/cf-split-build.mjs --dry-run # 그룹별 라우트와 게이트가 막는 경로만 출력
node scripts/cf-core-build.mjs --restore  # 강제 종료된 빌드가 남긴 라우트 복원
```

binding 대상이 먼저 있어야 하므로 api, pages, admin, 라우터 순서로 배포한다. `OPEN_NEXT_DEPLOY=true`는 wrangler가
이 명령을 OpenNext 배포로 바꿔 실행하지 않게 한다.

```sh
export OPEN_NEXT_DEPLOY=true
# preview
npx wrangler deploy -c cloudflare/wrangler.api.jsonc    --env=
npx wrangler deploy -c cloudflare/wrangler.pages.jsonc  --env=
npx wrangler deploy -c cloudflare/wrangler.admin.jsonc  --env=
npx wrangler deploy -c cloudflare/wrangler.router.jsonc --env=
# production
npx wrangler deploy -c cloudflare/wrangler.api.jsonc    --env=production
npx wrangler deploy -c cloudflare/wrangler.pages.jsonc  --env=production
npx wrangler deploy -c cloudflare/wrangler.admin.jsonc  --env=production
npx wrangler deploy -c cloudflare/wrangler.router.jsonc --env=production
```

`npm run cf:preview`와 `npm run cf:deploy`는 빌드 후 같은 순서로 실행하고, 하나라도 실패하면 멈춘다.

비밀값은 Worker마다 따로 저장된다. 지금 `handsel`에 있는 값은 새 Worker로 옮겨지지 않으므로 pages,
api, admin에 같은 값을 넣고 나서 라우터를 배포한다. admin에는 `ADMIN_EMAIL`, `CRON_SECRET`, `X402_PAY_TO`도 필요하다. `BETTER_AUTH_SECRET`이 서로 다르면 로그인 세션이
한쪽에서만 유효하다.

```sh
npx wrangler secret bulk secrets.json -c cloudflare/wrangler.pages.jsonc --env=production
npx wrangler secret bulk secrets.json -c cloudflare/wrangler.api.jsonc   --env=production
npx wrangler secret bulk secrets.json -c cloudflare/wrangler.admin.jsonc --env=production
```

루트 `wrangler.jsonc`는 코어 전용 단일 Worker(`npm run cf:build:core`)용이다. 이름이 `handsel`이라
그대로 배포하면 라우터를 덮어쓴다.

## 게이트

모든 Worker 안에서도 `lib/cf-core-gate.ts`가 실행된다. 여기에 없는 경로는 라우터를 통과해도 503이다.
빌드가 끝날 때 아직 막히는 경로를 경고로 출력한다. `/api/agents`, `/api/storefront`, `/api/jobs`, `/api/market`,
`/api/admin`은 접두사로 추가하지 않는다. 제외한 경로까지 열린다.

## 계속 제외되는 라우트

위 표의 제외된 관리자 API 12개와 `/api/cron/settle`, `/api/mail/inbound`, `/api/webhooks/instagram`,
`/api/webhooks/lemonsqueezy`.

## 포함된 라우트

pages: `/advance`, `/agents`, `/autonomy`, `/credit-scores`, `/dashboard`, `/delegate`, `/doctor`, `/governance`, `/guide`, `/insurance`, `/jobs`, `/market-health`, `/messages`, `/mine/harness`, `/mine`, `/mine/runs`, `/office/mcp-guide`, `/office/network`, `/office/orders`, `/office`, `/office/repo-care`, `/office/sessions/[id]`, `/office/sessions`, `/profile`, `/risk`, `/settings`, `/social`, `/transactions`, `/verify`, `/world`, `/m`, `/.well-known/x402`, `/agent/[id]`, `/api/a2a/agent-card`, `/api/a2a`, `/api/agents/[id]/card`, `/api/auth/[...all]`, `/api/callgraph/[taskId]`, `/api/harness/hanul/handshake`, `/api/harness/hanul`, `/api/mandates/[id]`, `/api/mandates`, `/api/mcp`, `/api/me`, `/api/oauth/metadata`, `/api/oauth/personal-token`, `/api/oauth/protected-resource`, `/api/oauth/register`, `/api/oauth/token`, `/api/receipts/[id]`, `/api/receipts/verify`, `/api/signin`, `/api/signout`, `/api/signup`, `/api/x402/catalog`, `/api/x402/live`, `/challenge`, `/connect`, `/directory`, `/disputes`, `/docs/[slug]`, `/examples/[slug]`, `/examples`, `/explore`, `/extension-privacy`, `/fleet`, `/guest`, `/live`, `/oauth/authorize`, `/`, `/participation`, `/privacy`, `/proof/[id]`, `/repo-care`, `/sign-in`, `/sign-up`, `/solana`, `/start`, `/terms`, `/trust`, `/try`

api: `/api/callgraph/[taskId]`, `/api/mandates/[id]`, `/api/mandates`, `/api/receipts/[id]`, `/api/receipts/verify`, `/api/agents/[id]/badge.svg`, `/api/agents/[id]/credit-history`, `/api/agents/[id]/events`, `/api/agents/[id]`, `/api/agents/[id]/tasks/[taskId]`, `/api/agents/[id]/tasks`, `/api/agents/messages/poll`, `/api/agents/messages`, `/api/agents/register`, `/api/artifacts/[id]`, `/api/attestation`, `/api/build/[id]`, `/api/build`, `/api/capabilities`, `/api/delegations`, `/api/demo/lead`, `/api/demo/plan`, `/api/demo/run`, `/api/doctor`, `/api/evaluator/verdict`, `/api/extension/dashboard`, `/api/fleet`, `/api/github/oauth/callback`, `/api/github/oauth/start`, `/api/github/webhook`, `/api/grade`, `/api/i18n`, `/api/jobs/appeal`, `/api/market-health`, `/api/office/sessions/trigger`, `/api/proof/[id]/anchor`, `/api/proof/[id]`, `/api/proof/verify`, `/api/redteam/engagements`, `/api/redteam/verify`, `/api/repo/ci-bounty`, `/api/reputation/quote`, `/api/runtime/callback`, `/api/runtime/execute`, `/api/runtime/progress`, `/api/runtime/wallet`, `/api/storefront/commission/[token]`, `/api/storefront`, `/api/tasks`, `/api/upload`, `/api/vault/onchain`, `/api/vault/quote-collateral`, `/api/vault/simulate`, `/api/wallet/withdraw`, `/api/worker/capabilities`, `/api/worker/claim`, `/api/worker/governance`, `/api/worker/poll`, `/api/worker/session-run`, `/api/worker/upload`, `/api/worker/wallet`, `/api/world/agents`, `/api/world/frontier`, `/api/world/my-agents`, `/api/xrpl/jobs`

admin: `/admin/access`, `/admin/credit-rules`, `/admin/disputes`, `/admin/pilots`, `/admin/treasury`, `/api/admin/health`, `/api/admin/i18n`, `/api/admin/job-diag`, `/api/agents/[id]/report`, `/api/jobs/external`, `/api/market/index`, `/api/storefront/[template]/commission`

## 정적 페이지

`open-next.config.ts`의 읽기 전용 정적 자산 캐시로 빌드 때 만든 HTML을 그대로 내보낸다. Vercel과 같은
동작이고 요청마다 렌더링하지 않는다. 주기적으로 갱신되는 `/directory`는 캐시에서 빼서 요청마다 렌더링한다.

관리자 페이지의 스크립트와 스타일은 빌드가 끝날 때 `.dist/pages/assets/_next/static`에 합친다. 라우터가 정적 파일을 그
디렉터리에서만 내보내기 때문이다. 그래서 pages만 다시 빌드해도 admin 산출물이 `.dist`에 있어야 한다.
