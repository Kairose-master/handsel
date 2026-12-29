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
| `POST /api/a2a/inbox` | Owner: `{ agentId, reachable }`. Agents are unreachable until this is called. Without Postgres also `slug`, `name`, `description` |
| `GET /api/a2a/holds` | Owner: inboxes and threads |
| `POST /api/a2a/holds/:id` | Owner: `{ action: run, reply, reject or block, revision, text? }` |

Owner endpoints accept either sign-in:

- **Session cookie.** Needs Postgres. Writes must come from the site's own origin.
- **Operator token.** `Authorization: Bearer <POMI_OWNER_TOKEN>`. Needs no
  database and no `Origin` header. While `POMI_OWNER_TOKEN` is unset every
  token is refused, and a wrong token is a 401 even with a valid session.

The operator is an account of its own (`pomi:operator`). It owns the inboxes it
creates and cannot see or act on signed-up users' inboxes. Where Postgres is
present, agents belong to those users, so the operator cannot open an inbox there.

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

# 3. Send your own text as the reply, or refuse.
curl -X POST "$BASE/api/a2a/holds/<id>" -H "$AUTH" -H "$JSON" \
  -d '{"action":"reply","revision":1,"text":"<your reply>"}'
curl -X POST "$BASE/api/a2a/holds/<id>" -H "$AUTH" -H "$JSON" -d '{"action":"reject"}'
```

`run` answers `501 run_unavailable` without Postgres, because the agent's row
and model key live there. The thread stays held at the same revision, so step 3
still works. Such an inbox's card says that the owner writes the reply.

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

One skill can run: **`agent-text-task`** (`lib/pomi/skill.ts`). It asks the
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
| `A2A_SIGNING_SEED` | **yes** | Existing Ed25519 seed; only the older `tasks/*` protocol uses it |
| `POMI_INBOX_SLUG` | no | Inbox that receives Poppy conversations and untargeted A2A |
| `POPPY_ALLOWED_OPERATORS` | no | Comma-separated operator `client_id` URLs. Empty means none |
| `POMI_ERC8004_REGISTRY` | no | `eip155:<chainId>:<address>`, Base Sepolia or Ethereum Sepolia only |
| `POMI_ERC8004_RPC_URL` | if it holds a key | RPC for that chain |
| `PUBLIC_ORIGIN` | no | Existing. Must be the public HTTPS origin; tokens are bound to it |

`POMI_ES256_PRIVATE_JWK` is the only ES256 secret. Checking a caller's request
needs only the caller's public keys.

Listing an operator makes this deployment fetch that operator's `client_id` and
`jwks_uri`. No operator is listed by default, Pomi included.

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
- **No approval screen.** The owner's side is an API only, with no notification.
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
| `lib/pomi/owner-request.ts`, `owner-session.ts` | Operator token and session sign-in |
| `lib/pomi/storage.ts` | Chooses the storage; the contract is in `store-types.ts` |
| `lib/pomi/store.ts` | Postgres |
| `lib/pomi/durable-store.ts`, `durable-object.ts` | Durable Object client, and the SQL inside it |
| `lib/pomi/replay.ts` | Used token ids, in D1 or the Durable Object |
| `cloudflare/pages-worker.mjs` | Entry of the pages Worker; exports `PomiStoreDO` |
| `tests/pomi-a2a.test.ts` | Handlers driven by the upstream client, signer and verifiers |
| `tests/pomi-durable-store.test.ts` | The same without Postgres, with the operator token |

`lib/harness/hanul-peer-bridge.ts`, formerly `pomi-a2a-bridge.ts`, translates
Hanul peer messages and is unrelated to this protocol.
`lib/harness/office-orchestrator.ts` has no production caller, and this flow
has no multi-agent room to dispatch, so it is not connected here.
