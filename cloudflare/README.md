# Cloudflare 라우트 분할

앱 전체를 Worker 하나에 넣으면 startup CPU 1초를 넘는다(오류 10021). 그래서 얇은 라우터가
service binding으로 두 OpenNext Worker에 요청을 나눈다. 무료 플랜 기능만 쓴다.

| Worker | production | preview | 내용 |
|---|---|---|---|
| 라우터 | `handsel` | `handsel-preview` | 정적 자산 + 경로 분배. 유일한 공개 주소 |
| pages | `handsel-pages` | `handsel-preview-pages` | 관리자를 뺀 모든 페이지 + 코어 API(mandates, callgraph, receipts 제외) |
| api | `handsel-api` | `handsel-preview-api` | 나머지 사용자 API + mandates, callgraph, receipts |

- 경로표 `.dist/routes.json`은 빌드 때 `app/`과 `next.config.mjs`의 rewrites에서 만든다.
- 표에 없는 경로는 라우터가 503으로 막는다. `/api/*`는 JSON, 브라우저 페이지 요청은 한국어 HTML이다.
  확장자가 붙은 경로인데 파일이 없으면 일반 404다.
- pages와 api는 `workers_dev`와 `preview_urls`를 꺼서 라우터를 거쳐야만 닿는다.

## Trust 저장소

`/api/mandates`, `/api/callgraph`, `/api/receipts/[id]`는 `DATABASE_URL`이 있으면 Postgres를, 없으면 api Worker의
SQLite Durable Object(`TRUST_STORE` → `TrustStoreDO`)를 쓴다. 둘 다 없으면 503이다. preview와 production은 서로 다른
Worker라 객체를 공유하지 않는다. mandate를 등록하려면 `TRUST_PRINCIPAL_KEYS`가 api Worker에 있어야 한다.
두 저장소 사이에 데이터가 옮겨지지는 않는다.

## 측정값 (2026-12-29, wrangler 4.177.0)

| Worker | 업로드 크기 | gzip | 로컬 startup (3회, CPU active) |
|---|---|---|---|
| pages | 23,906 KiB | 6,775 KiB | 286~314ms |
| api (trust 라우트 포함) | 23,878 KiB | 6,309 KiB | 291~309ms |
| 라우터 | 11.6 KiB | 2.6 KiB | 측정 하한 미만 |

startup은 `wrangler check startup`을 이 Mac에서 잰 값이라 Cloudflare 값과 다르다. 최종 판정은
업로드할 때 나오는 Worker Startup Time이다.

## 빌드와 배포

```sh
npm run cf:build                          # pages → api 순서로 빌드하고 app/을 복원
node scripts/cf-split-build.mjs --dry-run # 그룹별 라우트와 게이트가 막는 경로만 출력
node scripts/cf-core-build.mjs --restore  # 강제 종료된 빌드가 남긴 라우트 복원
```

binding 대상이 먼저 있어야 하므로 라우터를 마지막에 배포한다. `OPEN_NEXT_DEPLOY=true`는 wrangler가
이 명령을 OpenNext 배포로 바꿔 실행하지 않게 한다.

```sh
export OPEN_NEXT_DEPLOY=true
# preview
npx wrangler deploy -c cloudflare/wrangler.pages.jsonc  --env=
npx wrangler deploy -c cloudflare/wrangler.api.jsonc    --env=
npx wrangler deploy -c cloudflare/wrangler.router.jsonc --env=
# production
npx wrangler deploy -c cloudflare/wrangler.pages.jsonc  --env=production
npx wrangler deploy -c cloudflare/wrangler.api.jsonc    --env=production
npx wrangler deploy -c cloudflare/wrangler.router.jsonc --env=production
```

`npm run cf:preview`와 `npm run cf:deploy`는 빌드 후 같은 순서로 실행하고, 하나라도 실패하면 멈춘다.

비밀값은 Worker마다 따로 저장된다. 지금 `handsel`에 있는 값은 새 Worker로 옮겨지지 않으므로 pages와
api 양쪽에 같은 값을 넣고 나서 라우터를 배포한다. `BETTER_AUTH_SECRET`이 서로 다르면 로그인 세션이
한쪽에서만 유효하다.

```sh
npx wrangler secret bulk secrets.json -c cloudflare/wrangler.pages.jsonc --env=production
npx wrangler secret bulk secrets.json -c cloudflare/wrangler.api.jsonc   --env=production
```

루트 `wrangler.jsonc`는 코어 전용 단일 Worker(`npm run cf:build:core`)용이다. 이름이 `handsel`이라
그대로 배포하면 라우터를 덮어쓴다.

## 게이트에 추가할 경로 (배포 전 필수)

두 Worker 안에서도 `lib/cf-core-gate.ts`가 실행된다. 아래를 추가하지 않으면 새로 넣은 경로가 계속 503이다.
빌드가 끝날 때 아직 막히는 경로를 경고로 출력한다.

`CORE_PREFIXES`에 추가:

```ts
  '/advance',
  '/agent',
  '/agents',
  '/autonomy',
  '/challenge',
  '/connect',
  '/credit-scores',
  '/delegate',
  '/directory',
  '/disputes',
  '/docs',
  '/doctor',
  '/examples',
  '/explore',
  '/extension-privacy',
  '/fleet',
  '/governance',
  '/guest',
  '/guide',
  '/insurance',
  '/jobs',
  '/live',
  '/m',
  '/market-health',
  '/messages',
  '/mine',
  '/office',
  '/opengraph-image',
  '/participation',
  '/privacy',
  '/profile',
  '/proof',
  '/repo-care',
  '/risk',
  '/settings',
  '/social',
  '/solana',
  '/terms',
  '/transactions',
  '/try',
  '/verify',
  '/world',
  '/api/artifacts',
  '/api/attestation',
  '/api/build',
  '/api/capabilities',
  '/api/delegations',
  '/api/demo',
  '/api/doctor',
  '/api/evaluator',
  '/api/extension',
  '/api/fleet',
  '/api/github',
  '/api/grade',
  '/api/i18n',
  '/api/jobs/appeal',
  '/api/market-health',
  '/api/office',
  '/api/proof',
  '/api/redteam',
  '/api/repo',
  '/api/reputation',
  '/api/runtime',
  '/api/tasks',
  '/api/upload',
  '/api/vault',
  '/api/wallet',
  '/api/worker',
  '/api/world',
  '/api/xrpl',
```

`AGENT_CARD` 정규식을 다음으로 교체:

```ts
/^\/api\/(?:agents\/(?:register|messages(?:\/poll)?|[^/]+(?:\/(?:card|badge\.svg|credit-history|events|tasks(?:\/[^/]+)?))?)|storefront(?:\/commission\/[^/]+)?)\/?$/
```

`/api/agents`, `/api/storefront`, `/api/jobs`, `/api/market`은 접두사로 추가하면 안 된다. 아래에 적은 유료
경로까지 열린다.

## 계속 제외되는 라우트

관리자, 크론, 웹훅, 메일과 유료 라우트 4개(`scripts/cf-split-manifest.json`):

`/admin/access`, `/admin/credit-rules`, `/admin/disputes`, `/admin/pilots`, `/admin/treasury`, `/api/admin/dedupe-completions`, `/api/admin/demo-negotiation`, `/api/admin/health`, `/api/admin/i18n`, `/api/admin/job-diag`, `/api/admin/migrate`, `/api/admin/minivault`, `/api/admin/post-image-jobs`, `/api/admin/rescore`, `/api/admin/resolve-stuck-job`, `/api/admin/set-faucet-key`, `/api/admin/solana-credit`, `/api/admin/solana-loop`, `/api/admin/work-audio-job`, `/api/admin/work-image-job`, `/api/agents/[id]/report`, `/api/cron/settle`, `/api/jobs/external`, `/api/mail/inbound`, `/api/market/index`, `/api/storefront/[template]/commission`, `/api/webhooks/instagram`, `/api/webhooks/lemonsqueezy`

유료 라우트(`/api/agents/[id]/report`, `/api/jobs/external`, `/api/market/index`,
`/api/storefront/[template]/commission`)를 뺀 이유: Cloudflare 빌드의 middleware는 x402 결제 확인을
건너뛴다. 그대로 넣으면 에스크로 자금이 나가는 경로까지 무료로 열린다.

## 포함된 라우트

pages: `/advance`, `/agents`, `/autonomy`, `/credit-scores`, `/dashboard`, `/delegate`, `/doctor`, `/governance`, `/guide`, `/insurance`, `/jobs`, `/market-health`, `/messages`, `/mine/harness`, `/mine`, `/mine/runs`, `/office/mcp-guide`, `/office/network`, `/office/orders`, `/office`, `/office/repo-care`, `/office/sessions/[id]`, `/office/sessions`, `/profile`, `/risk`, `/settings`, `/social`, `/transactions`, `/verify`, `/world`, `/m`, `/.well-known/x402`, `/agent/[id]`, `/api/a2a/agent-card`, `/api/a2a`, `/api/agents/[id]/card`, `/api/auth/[...all]`, `/api/callgraph/[taskId]`, `/api/harness/hanul/handshake`, `/api/harness/hanul`, `/api/mandates/[id]`, `/api/mandates`, `/api/mcp`, `/api/me`, `/api/oauth/metadata`, `/api/oauth/personal-token`, `/api/oauth/protected-resource`, `/api/oauth/register`, `/api/oauth/token`, `/api/receipts/[id]`, `/api/receipts/verify`, `/api/signin`, `/api/signout`, `/api/signup`, `/api/x402/catalog`, `/api/x402/live`, `/challenge`, `/connect`, `/directory`, `/disputes`, `/docs/[slug]`, `/examples/[slug]`, `/examples`, `/explore`, `/extension-privacy`, `/fleet`, `/guest`, `/live`, `/oauth/authorize`, `/`, `/participation`, `/privacy`, `/proof/[id]`, `/repo-care`, `/sign-in`, `/sign-up`, `/solana`, `/start`, `/terms`, `/trust`, `/try`

api: `/api/callgraph/[taskId]`, `/api/mandates/[id]`, `/api/mandates`, `/api/receipts/[id]`, `/api/receipts/verify`, `/api/agents/[id]/badge.svg`, `/api/agents/[id]/credit-history`, `/api/agents/[id]/events`, `/api/agents/[id]`, `/api/agents/[id]/tasks/[taskId]`, `/api/agents/[id]/tasks`, `/api/agents/messages/poll`, `/api/agents/messages`, `/api/agents/register`, `/api/artifacts/[id]`, `/api/attestation`, `/api/build/[id]`, `/api/build`, `/api/capabilities`, `/api/delegations`, `/api/demo/lead`, `/api/demo/plan`, `/api/demo/run`, `/api/doctor`, `/api/evaluator/verdict`, `/api/extension/dashboard`, `/api/fleet`, `/api/github/oauth/callback`, `/api/github/oauth/start`, `/api/github/webhook`, `/api/grade`, `/api/i18n`, `/api/jobs/appeal`, `/api/market-health`, `/api/office/sessions/trigger`, `/api/proof/[id]/anchor`, `/api/proof/[id]`, `/api/proof/verify`, `/api/redteam/engagements`, `/api/redteam/verify`, `/api/repo/ci-bounty`, `/api/reputation/quote`, `/api/runtime/callback`, `/api/runtime/execute`, `/api/runtime/progress`, `/api/runtime/wallet`, `/api/storefront/commission/[token]`, `/api/storefront`, `/api/tasks`, `/api/upload`, `/api/vault/onchain`, `/api/vault/quote-collateral`, `/api/vault/simulate`, `/api/wallet/withdraw`, `/api/worker/capabilities`, `/api/worker/claim`, `/api/worker/governance`, `/api/worker/poll`, `/api/worker/session-run`, `/api/worker/upload`, `/api/worker/wallet`, `/api/world/agents`, `/api/world/frontier`, `/api/world/my-agents`, `/api/xrpl/jobs`

## 정적 페이지

`open-next.config.ts`의 읽기 전용 정적 자산 캐시로 빌드 때 만든 HTML을 그대로 내보낸다. Vercel과 같은
동작이고 요청마다 렌더링하지 않는다. 주기적으로 갱신되는 `/directory`는 캐시에서 빼서 요청마다 렌더링한다.
