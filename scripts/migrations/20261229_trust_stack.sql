-- Trust Stack: additive tables for lib/db/schema-trust.ts.
-- Idempotent: safe to run repeatedly. Touches no existing table.
-- Usage: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migrations/20261229_trust_stack.sql

CREATE TABLE IF NOT EXISTS consent_mandates (
  id                     text PRIMARY KEY,
  mandate_type           text NOT NULL,
  issuer_id              text NOT NULL,
  subject_id             text NOT NULL,
  parent_mandate_id      text,
  scope_tools            jsonb NOT NULL,
  max_per_tx_micro_usdc  bigint NOT NULL,
  max_daily_micro_usdc   bigint NOT NULL,
  spent_today_micro_usdc bigint NOT NULL DEFAULT 0,
  currency               text NOT NULL DEFAULT 'USDC',
  signature              text NOT NULL,
  public_key             text NOT NULL,
  issued_at              timestamptz NOT NULL,
  expires_at             timestamptz NOT NULL,
  revoked_at             timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT consent_mandates_mandate_type_check CHECK (mandate_type IN ('intent', 'cart'))
);

CREATE TABLE IF NOT EXISTS signed_receipts (
  receipt_id        text PRIMARY KEY,
  request_id        text NOT NULL,
  target            text NOT NULL,
  action            text NOT NULL,
  req_hash          text NOT NULL,
  nonce             text NOT NULL,
  result_hash       text NOT NULL,
  status            text NOT NULL,
  mandate_id        text,
  caller_id         text,
  server_signature  text NOT NULL,
  server_public_key text NOT NULL,
  issued_at         timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- Replay protection: a nonce can be recorded once, ever.
CREATE UNIQUE INDEX IF NOT EXISTS signed_receipts_nonce_unique ON signed_receipts (nonce);

CREATE TABLE IF NOT EXISTS call_graph_events (
  event_hash    text PRIMARY KEY,
  task_id       text NOT NULL,
  event_type    text NOT NULL,
  actor_id      text NOT NULL,
  parent_hashes jsonb NOT NULL,
  payload_hash  text NOT NULL,
  receipt_id    text,
  ifc_label     text NOT NULL,
  metadata      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT call_graph_events_ifc_label_check CHECK (ifc_label IN ('trusted_system', 'user_approved', 'untrusted_data'))
);

CREATE TABLE IF NOT EXISTS escrow_hyperedges (
  edge_id              text PRIMARY KEY,
  task_id              text NOT NULL,
  escrow_address       text NOT NULL,
  chain_id             integer NOT NULL,
  mode                 text NOT NULL,
  requester_id         text NOT NULL,
  worker_id            text,
  evaluator_id         text,
  bounty_micro_usdc    bigint NOT NULL,
  spec_hash            text NOT NULL,
  status               text NOT NULL,
  challenge_window_sec integer NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT escrow_hyperedges_mode_check CHECK (mode IN ('hash_commit_reveal', 'independent_evaluator'))
);

-- passed is deliberately nullable with no default: NULL = indeterminate, never a pass.
CREATE TABLE IF NOT EXISTS evaluator_verdicts (
  verdict_id      text PRIMARY KEY,
  task_id         text NOT NULL,
  evaluator_id    text NOT NULL,
  passed          boolean,
  score           integer,
  rationale_hash  text NOT NULL,
  signature       text NOT NULL,
  target_protocol text NOT NULL,
  receipt_id      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT evaluator_verdicts_target_protocol_check CHECK (target_protocol IN ('erc8195', 'handsel-v2'))
);

CREATE TABLE IF NOT EXISTS engram_links (
  link_id      text PRIMARY KEY,
  task_id      text NOT NULL,
  engram_uri   text NOT NULL,
  content_hash text NOT NULL,
  ifc_label    text NOT NULL DEFAULT 'untrusted_data',
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT engram_links_ifc_label_check CHECK (ifc_label IN ('trusted_system', 'user_approved', 'untrusted_data'))
);
