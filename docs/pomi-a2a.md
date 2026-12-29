# Pomi A2A and Poppy 1.0

Handsel implements the public Pomi A2A specification from
[YUINO-INC/pomi-a2a](https://github.com/YUINO-INC/pomi-a2a) at commit
`e3e8fe9`. This is an independent implementation. There is no affiliation with
Pomi or YUINO Inc., no Pomi endpoint has been called, and nothing here means
that Pomi calls Handsel.

The surface is off until configured, and stays closed if any required part is
missing.

## What happens to a message

```text
external agent ──▶ held ──owner: run──▶ running ──▶ reply_held ──owner: reply──▶ sent
                     └────────────owner: reply with own text──────────────────────▶┘
```

- Nothing runs before the owner approves the request, and no reply leaves
  before the owner approves the reply. These are two separate decisions.
- The sender sees `submitted` (A2A) or `working: true` (Poppy) for every open
  state. It is not told that a draft exists or that a run failed.
- Each decision names the `revision` the owner was looking at. If another
  message arrives first, the decision is refused with `stale`.

## Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /.well-known/poppy.json` | Poppy discovery; 404 until everything below is configured |
| `POST /api/a2a/poppy/conversations` | Start a conversation |
| `POST /api/a2a/poppy/conversations/:id/messages` | Follow-up message |
| `GET /api/a2a/poppy/conversations/:id/events` | Poll, with `cursor` and `wait` up to 25 seconds |
| `GET /.well-known/agent-card.json` | Platform card, signed when a key is set |
| `GET /.well-known/jwks.json` | Public key for card signatures |
| `GET /api/a2a/agents/:slug/card.json` | Signed card of one opted-in agent |
| `POST /api/a2a/agents/:slug` | A2A for that agent |
| `POST /api/a2a` | A2A with `params.tenant`, or the default inbox; also the older protocol |
| `GET /api/a2a/poppy/client.json`, `keys.json` | Handsel's own Poppy test operator; 404 unless its key is set |
| `GET /trust/approvals` | Operator: approval screen (Korean), linked from `/trust` |
| `POST /api/a2a/approvals/session`, `action` | The screen's sign-in and decision forms |
| `POST /api/a2a/inbox` | Owner: `{ agentId, reachable }`. Agents are unreachable until this is called. Without Postgres also `slug`, `name`, `description` |
| `GET /api/a2a/holds` | Owner: inboxes and threads |
| `POST /api/a2a/holds/:id` | Owner: `{ action: run, reply, reject or block, revision, text? }` |

The JSON owner endpoints accept either sign-in:

- **Session cookie.** Needs Postgres. Writes must come from the site's own origin.
- **Operator token.** `Authorization: Bearer <POMI_OWNER_TOKEN>`. Needs no
  database and no `Origin` header. While `POMI_OWNER_TOKEN` is unset every
  token is refused, and a wrong token is a 401 even with a valid session.

The operator is an account of its own (`pomi:operator`). It owns the inboxes it
creates and cannot see or act on signed-up users' inboxes. Where Postgres is
present, agents belong to those users, so the operator cannot open an inbox there.

### Approval screen

`/trust/approvals` is for the operator: it opens and closes inboxes, lists
requests, and runs, answers or rejects each one. It is server-rendered HTML
forms with no client script.

- Sign in by posting `POMI_OWNER_TOKEN` once. The answer is a
  `__Host-pomi_operator` cookie (`HttpOnly`, `Secure`, `SameSite=Strict`, 8
  hours). It holds a random id, an expiry and a MAC, not the token.
- The token never appears in a URL, in the page or in browser storage.
- Every write needs this site's own `Origin`, a live cookie and the session's
  CSRF token. Redirects carry only a fixed notice code.
- Without a valid cookie the page is the sign-in form, and storage is not read.
- The cookie works on this screen only; `/api/a2a/holds` and `inbox` ignore it.
- Signing out clears the cookie in that browser. To end every session at once,
  change `POMI_OWNER_TOKEN`.
- `PUBLIC_ORIGIN` must be the address in the browser, or every form is refused.

### Approve without a database

```sh
BASE=https://<your-host>
AUTH="Authorization: Bearer <POMI_OWNER_TOKEN>"
JSON="Content-Type: application/json"

# 1. Open an inbox. slug: 3 to 64 of a-z 0-9 _ - ; it cannot be changed later.
curl -X POST "$BASE/api/a2a/inbox" -H "$AUTH" -H "$JSON" \
  -d '{"agentId":"front","slug":"handsel_front","name":"Front desk","reachable":true}'

# 2. A signed message to $BASE/api/a2a/agents/handsel_front is now held. Read id and revision.
curl "$BASE/api/a2a/holds" -H "$AUTH"

# 3. Run record-request, check thread.draft in the answer, then release that draft.
curl -X POST "$BASE/api/a2a/holds/<id>" -H "$AUTH" -H "$JSON" -d '{"action":"run","revision":1}'
curl -X POST "$BASE/api/a2a/holds/<id>" -H "$AUTH" -H "$JSON" -d '{"action":"reply","revision":1}'

# Or send your own text as the reply, or refuse.
curl -X POST "$BASE/api/a2a/holds/<id>" -H "$AUTH" -H "$JSON" \
  -d '{"action":"reply","revision":1,"text":"<your reply>"}'
curl -X POST "$BASE/api/a2a/holds/<id>" -H "$AUTH" -H "$JSON" -d '{"action":"reject"}'
```

Without Postgres, `run` needs `HANDSEL_RECEIPT_SIGNING_KEY`. If that is missing
or malformed it answers `501 run_unavailable`, the thread stays held at the same
revision so step 3's other choices still work, and the inbox's card says that
the owner writes the reply.

### A2A methods

| Operation | v1.0 | v0.3 | Older Handsel protocol |
|---|---|---|---|
| Send | `SendMessage` | `message/send` | `tasks/send` |
| Read | `GetTask` | `tasks/get` | `tasks/get` |
| Cancel | `CancelTask` | `tasks/cancel` | `tasks/cancel` |

`tasks/get` and `tasks/cancel` exist in two protocols on `/api/a2a`. A call
with `metadata.stateToken` is the older one. Without it, a call with an
`Authorization: Bearer` header is v0.3. The older protocol is unchanged: it
only records intake and never executes.

## The skill that runs

Each deployment has one. The card names the one it really has.

| Deployment has | Skill | What it does |
|---|---|---|
| `DATABASE_URL` | `agent-text-task` | The inbox's agent writes a text answer with its own model |
| no `DATABASE_URL`, a signing key | `record-request` | Records the request and signs a receipt |
| neither | none | The owner writes the reply |

### `record-request`

`lib/pomi/record-skill.ts`. After the owner approves the request, it stores a
receipt signed with `HANDSEL_RECEIPT_SIGNING_KEY` in the thread and drafts a
reply that contains it. The reply still waits for the second approval.

**It does not run an AI model, does not carry out the request and does not move
money.** `status: "completed"` in the receipt means that the recording completed.

The reply is JSON text: `{ status: "recorded", note, result, receipt }`. To check it:

- `POST /api/receipts/verify` with `{ receipt, expectedRequest: { requestId, reqHash, nonce } }`.
  Add Handsel's public key as `trustedServerKeys`; without it, anyone could have signed.
- `requestId` is the id of the sender's latest message.
- `resultHash` is the SHA-256 of `result` as canonical JSON (keys sorted, no spaces).
- `reqHash` is the same over this object, with every message sent so far in order:

```json
{ "threadId": "<task or conversation id>", "revision": 1, "messages": [{ "id": "<message id>", "text": "<text>" }] }
```

`text` is what Handsel stored: trimmed, `\n` line breaks, invisible characters removed.

Running again signs another receipt. All of them stay in the thread's `receipts`,
which only the owner sees, even if the owner sends other words instead.

### `agent-text-task`

`lib/pomi/skill.ts`. It asks the
inbox's own agent for a text answer through `askAgent`, the executor behind
agent auto-reply, and records the run in `agent_tasks`.

- Only agents on the `cloud` runtime are accepted. That path is one chat
  completion on the owner's configured provider, with no tools. The provider
  may bill the owner for it as usual.
- `runAgentTask` is not used. Its callback recalculates credit, which can
  publish on chain, and the `platform` runtime has a `send_usdc` tool.
- No escrow, wallet, settlement or credit score is involved.
- For other runtimes the owner can still write the reply.

## Configuration

| Name | Secret | Purpose |
|---|---|---|
| `POMI_ES256_PRIVATE_JWK` | **yes** | P-256 private key, as a JSON JWK, that signs Agent Cards |
| `POMI_OWNER_TOKEN` | **yes** | Operator token for the owner endpoints. Use a long random value, such as `openssl rand -hex 32` |
| `HANDSEL_RECEIPT_SIGNING_KEY` | **yes** | Existing Ed25519 key, PKCS#8 PEM. `record-request` signs with it |
| `POPPY_TEST_OPERATOR_PRIVATE_JWK` | **yes** | P-256 private JWK of Handsel's own test operator. Use a key of its own. Unset means the operator's two documents are 404 |
| `A2A_SIGNING_SEED` | **yes** | Existing Ed25519 seed; only the older `tasks/*` protocol uses it |
| `POMI_INBOX_SLUG` | no | Inbox that receives Poppy conversations and untargeted A2A |
| `POPPY_ALLOWED_OPERATORS` | no | Comma-separated operator `client_id` URLs. Empty means none |
| `POMI_ERC8004_REGISTRY` | no | `eip155:<chainId>:<address>`, Base Sepolia or Ethereum Sepolia only |
| `POMI_ERC8004_RPC_URL` | if it holds a key | RPC for that chain |
| `PUBLIC_ORIGIN` | no | Existing. Must be the public HTTPS origin; tokens are bound to it |

Checking a caller's request
needs only the caller's public keys.

Listing an operator makes this deployment fetch that operator's `client_id` and
`jwks_uri`. No operator is listed by default, Pomi included.

## Test operator

Handsel can act as a Poppy operator itself, so the whole conversation can be
tried without Pomi. With `POPPY_TEST_OPERATOR_PRIVATE_JWK` set it publishes:

- `client_id`: `<PUBLIC_ORIGIN>/api/a2a/poppy/client.json`
- `jwks_uri`: `<PUBLIC_ORIGIN>/api/a2a/poppy/keys.json`

Publishing is not trusting. Requests are accepted only after that `client_id`
is put in `POPPY_ALLOWED_OPERATORS`, which is empty by default. Whoever holds
the key can then open conversations, which are held like any other.

### Enable on preview

Nothing here has been run. Deploy this code to the preview pages and router
Workers first (`cloudflare/README.md`). `wrangler secret put` applies at once and
overwrites, so check the list before setting the receipt key.

```sh
export BASE=https://handsel-preview.kairose-master.workers.dev   # must equal PUBLIC_ORIGIN
secret() { npx wrangler secret "$@" -c cloudflare/wrangler.pages.jsonc --env=; }
KEY=~/.hanul-secrets/handsel-preview-poppy-test-operator-jwk

secret list   # names only

# 1. A key for the operator alone. Written to a private file, not printed.
(umask 077; node -e 'process.stdout.write(JSON.stringify(require("node:crypto").generateKeyPairSync("ec",{namedCurve:"P-256"}).privateKey.export({format:"jwk"})))' > "$KEY")
secret put POPPY_TEST_OPERATOR_PRIVATE_JWK < "$KEY"

# 2. record-request needs the receipt key. Skip if the list above has it.
secret put HANDSEL_RECEIPT_SIGNING_KEY < ~/.hanul-secrets/handsel-receipt-signing.key

# 3. Which inbox, and which operator.
printf %s handsel_front | secret put POMI_INBOX_SLUG
printf %s "$BASE/api/a2a/poppy/client.json" | secret put POPPY_ALLOWED_OPERATORS

# 4. Open the inbox: on $BASE/trust/approvals, or with the operator token.
curl -X POST "$BASE/api/a2a/inbox" -H "Content-Type: application/json" \
  -H @<(printf 'Authorization: Bearer %s' "$(cat ~/.hanul-secrets/handsel-preview-pomi-owner-token)") \
  -d '{"agentId":"front","slug":"handsel_front","name":"Front desk","reachable":true}'

# 5. Talk to it as the test operator. Approve on $BASE/trust/approvals in between.
curl "$BASE/api/a2a/poppy/client.json"
export POPPY_TEST_OPERATOR_PRIVATE_JWK="$(cat "$KEY")" HANDSEL_BASE="$BASE"
node_modules/.bin/tsx lib/pomi/test-operator-client.ts discover
node_modules/.bin/tsx lib/pomi/test-operator-client.ts start "Please record this"
node_modules/.bin/tsx lib/pomi/test-operator-client.ts events <conversation_id>
```

If `POMI_INBOX_SLUG` or `POPPY_ALLOWED_OPERATORS` already exists as a plain
variable, change it in the dashboard instead: a secret cannot reuse its name.

To turn it off:

```sh
secret delete POPPY_ALLOWED_OPERATORS
secret delete POPPY_TEST_OPERATOR_PRIVATE_JWK
unset POPPY_TEST_OPERATOR_PRIVATE_JWK
```

### Enable on production

Only if the owner decides to. Use the same steps with these values, and a new key:

```sh
export BASE=https://<production host>   # must equal PUBLIC_ORIGIN
secret() { npx wrangler secret "$@" -c cloudflare/wrangler.pages.jsonc --env=production; }
KEY=~/.hanul-secrets/handsel-production-poppy-test-operator-jwk
# step 4 reads ~/.hanul-secrets/handsel-production-pomi-owner-token
```

To accept a different operator, list its `client_id` instead, separated by
commas, and leave `POPPY_TEST_OPERATOR_PRIVATE_JWK` unset.

## Storage

| Deployment has | Inboxes, blocks, threads | Used token ids |
|---|---|---|
| `DATABASE_URL` | Postgres | see below |
| no `DATABASE_URL`, `POMI_STORE` bound | Durable Object | Durable Object |
| neither | 503 | 503 |

Used token ids go to D1 when **`POMI_REPLAY_DB`** is bound, else to the
`POMI_STORE` Durable Object, else signed requests get 503. Vercel has neither
binding, so its signed surface stays closed as before. Nothing falls back to memory.

Setting `DATABASE_URL` later switches to Postgres. Nothing is copied over.

### Durable Object

`PomiStoreDO` is one SQLite-backed object per Worker, which the Workers Free
plan allows. A thread update is a compare-and-swap on its version, and a token
id is used by inserting it, so of several simultaneous attempts one wins.

Only the pages Worker serves these routes, so only `cloudflare/wrangler.pages.jsonc`
has the binding. It is already there:

```jsonc
"main": "pages-worker.mjs",   // OpenNext's worker.js plus the PomiStoreDO export
"durable_objects": { "bindings": [{ "name": "POMI_STORE", "class_name": "PomiStoreDO" }] },
"migrations": [{ "tag": "pomi-store-v1", "new_sqlite_classes": ["PomiStoreDO"] }],
"env": {
  "production": {
    "name": "handsel-pages",
    // Repeated because wrangler does not inherit durable_objects.
    "durable_objects": { "bindings": [{ "name": "POMI_STORE", "class_name": "PomiStoreDO" }] }
  }
}
```

- `handsel-preview-pages` and `handsel-pages` are different Workers, so each has
  its own object. Do not add `script_name`: that would share one.
- The first deploy applies the migration and creates the class. Do not edit an
  applied migration; add a new tag.
- Set the token once per Worker. The command prompts for the value:

```sh
npx wrangler secret put POMI_OWNER_TOKEN -c cloudflare/wrangler.pages.jsonc --env=            # preview
npx wrangler secret put POMI_OWNER_TOKEN -c cloudflare/wrangler.pages.jsonc --env=production
```

- `PUBLIC_ORIGIN` must be the router's public URL, since callers' tokens name it.
- The core-only Worker in the root `wrangler.jsonc` has no binding and answers 503.

## ERC-8004

- **Not configured:** callers are not checked. The owner sees
  `passport: "not_checked"`. This is looser than the specification, which
  always requires a passport.
- **Configured:** a passport is required. The card must claim the registry, and
  `tokenURI(agentId)` must lead to a registration document that names the same
  card. Only then is `passport: "verified"` recorded. Any failure is a 403.
- Mainnet registries are refused.
- Handsel's own cards do not claim a Pomi passport.

## Known gaps

- **OAuth metadata.** The Poppy specification requires a host that serves
  `/.well-known/oauth-protected-resource`, as Handsel does, to list
  `https://<domain>` in `protected_resources` in its authorization server
  metadata. `app/api/oauth/metadata/route.ts` does not yet. Until
  `protected_resources: [origin]` is added there, a conforming client should
  reject discovery.
- **No notification.** The approval screen shows new requests only when reloaded.
- **The approval screen is the operator's only.** Signed-up owners on a Postgres
  deployment still use the API.
- **Sign-in attempts are limited per instance**, so the token must be long and random.
- **Receipts are not in `/api/receipts/:id`.** That route reads Postgres. The
  copy in the reply can be verified by itself.
- **The receipt's public key is not published** at a URL; hand it to callers separately.
- **No outbound client.** Handsel does not send messages to Pomi users.
- **Poppy `authorization`, `user_requested` and `session_ended`** are never sent.
- **IP rate limits are per instance.** The limits on open requests (10 per
  caller, 200 per inbox) are stored, but two simultaneous requests can exceed
  them slightly.
- **Long threads.** Without Postgres a thread stops taking messages at about
  1.9 MB, and the holds list leaves out the oldest threads past about 8 million
  characters.
- **No export or deletion** of what the Durable Object holds.

## Code

| Path | Contents |
|---|---|
| `lib/pomi/vendor/` | Upstream reference code, Apache-2.0; see `NOTICE` |
| `lib/pomi/thread.ts` | Approval state machine, pure |
| `lib/pomi/inbound.ts`, `poppy.ts` | The two protocols; neither can execute or reply |
| `lib/pomi/owner.ts` | The only code that starts a run or releases a reply |
| `lib/pomi/skill.ts`, `record-skill.ts` | The two skills |
| `lib/pomi/operator-session.ts`, `app/trust/approvals/`, `app/api/a2a/approvals/` | Approval screen, its cookie and form checks |
| `lib/pomi/test-operator.ts`, `test-operator-client.ts` | Handsel's own test operator, and a command-line caller for it |
| `lib/pomi/owner-request.ts`, `owner-session.ts` | Operator token and session sign-in |
| `lib/pomi/storage.ts` | Chooses the storage; the contract is in `store-types.ts` |
| `lib/pomi/store.ts` | Postgres |
| `lib/pomi/durable-store.ts`, `durable-object.ts` | Durable Object client, and the SQL inside it |
| `lib/pomi/replay.ts` | Used token ids, in D1 or the Durable Object |
| `cloudflare/pages-worker.mjs` | Entry of the pages Worker; exports `PomiStoreDO` |
| `tests/pomi-a2a.test.ts` | Handlers driven by the upstream client, signer and verifiers |
| `tests/pomi-durable-store.test.ts` | The same without Postgres, with the operator token |
| `tests/pomi-interop.test.ts` | Upstream Poppy operator against the handlers, with the test operator's own documents |
| `tests/pomi-approvals.test.ts` | `record-request` and the approval screen |

`lib/harness/hanul-peer-bridge.ts`, formerly `pomi-a2a-bridge.ts`, translates
Hanul peer messages and is unrelated to this protocol.
`lib/harness/office-orchestrator.ts` has no production caller, and this flow
has no multi-agent room to dispatch, so it is not connected here.
