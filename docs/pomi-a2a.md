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
forms, which work without JavaScript.

One small script refreshes the signed-in screen every 10 seconds where the
Durable Object holds the threads. On Postgres it has no timer, which would keep
a serverless database awake, and refreshes when the tab is shown again. It waits while
a field has the cursor or holds unsent text, just after a tap, key, pointer move
or scroll, while a decision is being sent, and while the tab is hidden or
offline. It can be paused, until the page next loads, or run at once.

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

# 3. Run the skill, check thread.draft in the answer, then release that draft.
curl -X POST "$BASE/api/a2a/holds/<id>" -H "$AUTH" -H "$JSON" -d '{"action":"run","revision":1}'
curl -X POST "$BASE/api/a2a/holds/<id>" -H "$AUTH" -H "$JSON" -d '{"action":"reply","revision":1}'

# Or send your own text as the reply, or refuse.
curl -X POST "$BASE/api/a2a/holds/<id>" -H "$AUTH" -H "$JSON" \
  -d '{"action":"reply","revision":1,"text":"<your reply>"}'
curl -X POST "$BASE/api/a2a/holds/<id>" -H "$AUTH" -H "$JSON" -d '{"action":"reject"}'
```

Without Postgres, `run` needs the `AI` binding or `HANDSEL_RECEIPT_SIGNING_KEY`.
With neither usable it answers `501 run_unavailable`, the thread stays held at the same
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

The first row that fits the inbox applies. The card names the one it really has.

| The inbox has | Skill | What it does |
|---|---|---|
| a signed-up user's agent on the `cloud` runtime, with a model key that works | `agent-text-task` | That agent writes a text answer with its own model |
| no such agent, `AI` and `POMI_STORE` bound | `workers-ai-reply` | A small Cloudflare model drafts a text answer |
| neither of those, a signing key | `record-request` | Records the request and signs a receipt |
| none of them | none | The owner writes the reply |

The operator's inbox never has such an agent, so its skill does not depend on
`DATABASE_URL`. If the database cannot say whether a user's agent has a key, `run`
answers `501 run_unavailable` and the request stays held: it is not handed to a
model its owner did not choose.

### `workers-ai-reply`

`lib/pomi/workers-ai-skill.ts`. After the owner approves the request, one chat
completion on Cloudflare Workers AI drafts a plain-text reply. The reply still
waits for the second approval, as it is or replaced by the owner's text.

- **No tools and no payments.** The model gets only the conversation, fenced as
  untrusted text. It cannot carry out what was asked, and its draft can be wrong.
- The model is `@cf/ibm-granite/granite-4.0-h-micro` unless
  `POMI_WORKERS_AI_MODEL` names another. Cloudflare
  [retired](https://developers.cloudflare.com/changelog/post/2026-05-08-planned-model-deprecations/)
  `@cf/meta/llama-3.1-8b-instruct` on 2026-05-30.
- A prompt over 20,000 bytes (about 6,000 Korean characters) is refused with
  `409 too_long`. An answer cut off at 512 tokens is a failed run, not a draft.

**Daily limit.** 40 runs per UTC day, or `POMI_WORKERS_AI_DAILY_CAP` (at most 100;
0 turns the skill off and the next row of the table applies). `PomiStoreDO` counts
a run before the model is called, and failed runs stay counted. Past the limit
`run` answers `409 daily_limit`: the thread and any draft stay as they were, and
the owner can still write the reply. Signed-up users' inboxes stop at half of the
limit, so they cannot use up the operator's runs. It does not switch to `record-request` by
itself, because the owner approved something else.

**Cost.** Cloudflare [gives](https://developers.cloudflare.com/workers-ai/platform/pricing/)
each account 10,000 neurons a day. A run on the default model uses at most about
36, so 100 runs use about 3,600. For a dearer model the limit is lowered until a
day's worst case fits in 4,800: 24 runs for `@cf/google/gemma-4-26b-a4b-it`, and
one for a model whose price the code does not know. 4,800 because preview and
production count separately but share the account's allocation. Anything else on
the account that uses Workers AI shares it too. Past it, Workers Free refuses and
**Workers Paid bills**.

**Not on yet.** `cloudflare/wrangler.pages.jsonc` has no `AI` binding. Add it at
the top level for preview, and again under `env.production`, because wrangler does
not inherit it:

```jsonc
"ai": { "binding": "AI" }
```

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
| `POMI_ERC8004_MODE` | no | `opt_in` (default) or `required`. Any other value means `required` |
| `POMI_WORKERS_AI_MODEL` | no | Workers AI model for `workers-ai-reply` |
| `POMI_WORKERS_AI_DAILY_CAP` | no | Its runs per UTC day: 0 to 100, default 40 |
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
| `POMI_STORE` bound, with or without `DATABASE_URL` | Durable Object | Durable Object |
| no binding, `DATABASE_URL` | Postgres | see below |
| neither | 503 | 503 |

Used token ids go to D1 when **`POMI_REPLAY_DB`** is bound, else to the
`POMI_STORE` Durable Object, else signed requests get 503. Vercel has neither
binding, so its signed surface stays closed as before. Nothing falls back to memory.

Setting `DATABASE_URL` later changes nothing here: the object keeps the operator's
inbox and held threads. Postgres is then read only to check that a signed-up user
owns the agent they open an inbox for, and whether that agent has a model. Nothing
is copied between the two stores, so do not remove the binding.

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
- **Configured, `opt_in` (default):** a caller whose card claims nothing in this
  registry is held like any other, as `not_checked`. A caller that does claim it
  is checked: `tokenURI(agentId)` must lead to a registration document that names
  the same card. Then `passport: "verified"` is recorded; otherwise it is a 403.
- **Configured, `required`:** the same check, and no claim is a 403 too.
- A claim that cannot be confirmed is refused, also when the RPC is down or the
  document is on `ipfs://`, which is not fetched. `https:` and `data:` work.
- `verified` says which registration a card belongs to. It does not vouch for the
  caller, and every message still needs both approvals.
- Only chain 84532 (Base Sepolia) and 11155111 (Ethereum Sepolia) are accepted.
  With any other registry, or only one of the two settings, every caller is refused.

The official IdentityRegistry has the same address on both testnets
([erc-8004-contracts](https://github.com/erc-8004/erc-8004-contracts)). For Base Sepolia:

```sh
POMI_ERC8004_REGISTRY=eip155:84532:0x8004A818BFB912233c491871b3d84c89A494BD9e
POMI_ERC8004_RPC_URL=https://sepolia.base.org   # public and rate-limited
```

### Registering Handsel

Not done, and Handsel's own cards claim no registration. Checking callers does not
need it. It would take:

1. A wallet for this alone, with a little Base Sepolia ETH from a faucet for gas.
   It owns the registration.
2. A registration document at a public HTTPS URL, of type
   `https://eips.ethereum.org/EIPS/eip-8004#registration-v1`, whose `services`
   has an `A2A` entry with the exact card URL.
3. A `register(...)` transaction with that URL on the registry above, which
   assigns the `agentId`. Then add `{ agentId, agentRegistry }` to the document.
4. A code change so that the card claims the same pair (`withErc8004Extension`
   in `lib/pomi/vendor/inbound.ts`) before it is signed.

## Known gaps

- **OAuth metadata.** The Poppy specification requires a host that serves
  `/.well-known/oauth-protected-resource`, as Handsel does, to list
  `https://<domain>` in `protected_resources` in its authorization server
  metadata. `app/api/oauth/metadata/route.ts` does not yet. Until
  `protected_resources: [origin]` is added there, a conforming client should
  reject discovery.
- **No notification.** New requests appear only on an open approval screen.
- **The owner cannot pick a skill.** The approval routes take no `skill`, so
  `record-request` is not selectable while `workers-ai-reply` is on.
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
| `lib/pomi/skill.ts`, `workers-ai-skill.ts`, `record-skill.ts` | The three skills |
| `lib/pomi/skill-choice.ts` | Which of them this deployment runs |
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
| `tests/pomi-workers-ai.test.ts` | `workers-ai-reply`, its daily limit, and the choice of skill |
| `tests/pomi-passport-optin.test.ts` | ERC-8004 modes |

`lib/harness/hanul-peer-bridge.ts`, formerly `pomi-a2a-bridge.ts`, translates
Hanul peer messages and is unrelated to this protocol.
`lib/harness/office-orchestrator.ts` has no production caller, and this flow
has no multi-agent room to dispatch, so it is not connected here.
