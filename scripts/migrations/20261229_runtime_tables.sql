-- Runtime tables: everything application code otherwise creates lazily on first use.
-- Additive and idempotent: only CREATE ... IF NOT EXISTS and ADD COLUMN IF NOT EXISTS.
-- Run after the base schema (scripts/migrate.mjs); it alters job_specs, credit_scores,
-- "creditTransaction" and indexes agent_events. See docs/empty-db-bootstrap.md.
--
-- Drafted with `node scripts/runtime-ddl.mjs`. Do not regenerate this file in place once
-- it has been applied anywhere: put later changes in a new migration.
-- tests/empty-db-bootstrap.test.ts fails when lib/ or app/ outgrows the migrations.
--
-- agent_events_job_completed_once is UNIQUE. It cannot fail on an empty database; on one
-- that already holds duplicate JOB_COMPLETED rows, see lib/db/completion-dedupe.ts first.

-- app/api/demo/lead/route.ts
CREATE TABLE IF NOT EXISTS demo_leads (
         id text PRIMARY KEY,
         email text NOT NULL,
         kind text,
         prompt text,
         created_at timestamptz NOT NULL DEFAULT now()
       );

-- app/api/xrpl/jobs/route.ts
CREATE TABLE IF NOT EXISTS xrpl_external_job_payment (
      invoice_id text PRIMARY KEY,
      body_hash text NOT NULL,
      payment_hash text UNIQUE,
      payer text,
      state text NOT NULL CHECK (state IN ('settling','settled','posting','complete','failed')),
      response_status integer,
      response_body jsonb,
      payment_response jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

-- lib/a2a/tasks.ts
CREATE TABLE IF NOT EXISTS a2a_task_event (
       lineage text NOT NULL,
       seq integer NOT NULL,
       token text NOT NULL,
       created_at timestamptz NOT NULL DEFAULT now(),
       PRIMARY KEY (lineage, seq)
     );

-- lib/advance-server.ts
CREATE TABLE IF NOT EXISTS agent_advance (
           id text PRIMARY KEY,
           borrower_agent_id text NOT NULL,
           lender_agent_id text NOT NULL,
           delegation_id text,
           collateral_contract text NOT NULL,
           collateral_job_id integer NOT NULL,
           advance_usd numeric(12,2) NOT NULL,
           fee_usd numeric(12,2) NOT NULL,
           pledge_usd numeric(12,2) NOT NULL,
           ltv double precision NOT NULL,
           fee_rate double precision NOT NULL,
           status text NOT NULL,
           failure text,
           assign_tx text,
           disburse_tx text,
           created_at timestamptz NOT NULL DEFAULT now(),
           updated_at timestamptz NOT NULL DEFAULT now()
         );

-- lib/agent-harness-server.ts
CREATE TABLE IF NOT EXISTS agent_harness (
           agent_id text PRIMARY KEY,
           harness_id text,
           updated_at timestamptz NOT NULL DEFAULT now()
         );

-- lib/agent-lineage-server.ts
CREATE TABLE IF NOT EXISTS agent_lineage (
         child_agent_id text PRIMARY KEY,
         parent_agent_id text,
         user_id text NOT NULL,
         mutation jsonb NOT NULL DEFAULT '{}'::jsonb,
         seeded_usd numeric NOT NULL DEFAULT 0,
         born_at timestamptz NOT NULL DEFAULT now(),
         retired_at timestamptz,
         retire_reason text
       );

-- lib/agent-reply-server.ts
CREATE TABLE IF NOT EXISTS agent_auto_reply (
         agent_id text PRIMARY KEY,
         enabled boolean NOT NULL DEFAULT false,
         updated_at timestamptz NOT NULL DEFAULT now()
       );

-- lib/agent-repo.ts
CREATE TABLE IF NOT EXISTS agent_repo (
       agent_id text PRIMARY KEY,
       repo_full_name text NOT NULL,
       bound_at timestamptz NOT NULL DEFAULT now()
     );
CREATE TABLE IF NOT EXISTS agent_repo_commit (
       agent_id text NOT NULL,
       job_id integer NOT NULL,
       repo_full_name text NOT NULL,
       path text NOT NULL,
       committed_at timestamptz NOT NULL DEFAULT now(),
       PRIMARY KEY (agent_id, job_id)
     );

-- lib/agent-skills.ts
CREATE TABLE IF NOT EXISTS agent_skill (
       agent_id text NOT NULL,
       slug text NOT NULL,
       name text NOT NULL,
       version text,
       summary text NOT NULL DEFAULT '',
       instructions text NOT NULL,
       truncated boolean NOT NULL DEFAULT false,
       url text NOT NULL DEFAULT '',
       installed_at timestamptz NOT NULL DEFAULT now(),
       PRIMARY KEY (agent_id, slug)
     );

-- lib/billing-server.ts
CREATE TABLE IF NOT EXISTS pilot_lead (
         order_id   text PRIMARY KEY,
         email      text NOT NULL,
         name       text,
         total_usd  numeric NOT NULL,
         test_mode  boolean NOT NULL DEFAULT false,
         created_at timestamptz NOT NULL DEFAULT now()
       );
CREATE TABLE IF NOT EXISTS office_subscription (
         subscription_id text PRIMARY KEY,
         email           text NOT NULL,
         tier_id         text,
         status          text NOT NULL,
         variant_name    text,
         renews_at       timestamptz,
         ends_at         timestamptz,
         test_mode       boolean NOT NULL DEFAULT false,
         updated_at      timestamptz NOT NULL DEFAULT now()
       );

-- lib/callback/settlement-queue.ts
CREATE TABLE IF NOT EXISTS settlement_queue (
         id         text PRIMARY KEY,
         task_id    text NOT NULL UNIQUE,
         agent_id   text NOT NULL,
         status     text NOT NULL DEFAULT 'pending',
         attempts   integer NOT NULL DEFAULT 0,
         run_after  timestamptz NOT NULL DEFAULT now(),
         locked_at  timestamptz,
         last_error text,
         created_at timestamptz NOT NULL DEFAULT now(),
         updated_at timestamptz NOT NULL DEFAULT now()
       );

-- lib/claim-ticket.ts
CREATE TABLE IF NOT EXISTS claim_tickets (
       job_ref text PRIMARY KEY,
       holder text NOT NULL,
       redeemed boolean NOT NULL DEFAULT false,
       created_at timestamptz NOT NULL DEFAULT now(),
       redeemed_at timestamptz
     );

-- lib/custom-harness-server.ts
CREATE TABLE IF NOT EXISTS custom_harness (
           user_id text NOT NULL,
           id text NOT NULL,
           label text NOT NULL,
           bin text NOT NULL,
           args_template text NOT NULL DEFAULT '',
           brief_on_stdin boolean NOT NULL DEFAULT false,
           deliverable_path text NOT NULL,
           updated_at timestamptz NOT NULL DEFAULT now(),
           PRIMARY KEY (user_id, id)
         );

-- lib/db/ensure-columns.ts
CREATE TABLE IF NOT EXISTS ci_bounty_policies (
    repo_full_name text PRIMARY KEY,
    funder_agent_id text NOT NULL,
    bounty_usd numeric(18,2) NOT NULL,
    daily_cap_usd numeric(18,2) NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    created_by text,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
CREATE TABLE IF NOT EXISTS build_runs (
    id text PRIMARY KEY,
    requester_agent_id text NOT NULL,
    goal text NOT NULL,
    repo_full_name text NOT NULL,
    budget_base_units text NOT NULL,
    drawn_base_units text NOT NULL,
    refunded_base_units text NOT NULL,
    closed boolean NOT NULL DEFAULT false,
    status text NOT NULL,
    spec_hash text,
    bounty_usd numeric(18,2),
    fee_usd numeric(18,2),
    reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
CREATE TABLE IF NOT EXISTS redteam_origin_proofs (
    target_key text NOT NULL,
    user_id text NOT NULL,
    nonce text NOT NULL,
    verified_at timestamptz,
    issued_at timestamptz NOT NULL DEFAULT now()
  );

-- lib/economic-identity.ts
CREATE TABLE IF NOT EXISTS economic_organization (
         org_id text PRIMARY KEY,
         name text NOT NULL,
         created_at timestamptz NOT NULL DEFAULT now()
       );
CREATE TABLE IF NOT EXISTS operator_organization (
         operator_id text PRIMARY KEY,
         org_id text NOT NULL,
         strength text NOT NULL DEFAULT 'claimed',
         updated_at timestamptz NOT NULL DEFAULT now()
       );

-- lib/gas-budget.ts
CREATE TABLE IF NOT EXISTS gas_spend (
         id         text PRIMARY KEY,
         lane       text NOT NULL,
         agent_id   text,
         usd        numeric(12,6) NOT NULL,
         label      text,
         created_at timestamptz NOT NULL DEFAULT now()
       );

-- lib/github-identity.ts
CREATE TABLE IF NOT EXISTS github_identities (
       user_id           text PRIMARY KEY,
       github_user_id    text NOT NULL,
       login             text NOT NULL,
       avatar_url        text,
       access_token_enc  text NOT NULL,
       refresh_token_enc text,
       expires_at        timestamptz,
       updated_at        timestamptz NOT NULL DEFAULT now()
     );

-- lib/harness-run-server.ts
CREATE TABLE IF NOT EXISTS harness_run (
           task_id text PRIMARY KEY,
           agent_id text NOT NULL,
           harness_id text,
           model text,
           phase text NOT NULL DEFAULT 'plan',
           started_at timestamptz NOT NULL DEFAULT now(),
           updated_at timestamptz NOT NULL DEFAULT now(),
           finished_at timestamptz,
           ok boolean,
           cpu_pct double precision,
           mem_used_mb double precision,
           mem_total_mb double precision,
           tokens_used double precision
         );
CREATE TABLE IF NOT EXISTS harness_run_event (
           id bigserial PRIMARY KEY,
           task_id text NOT NULL,
           at timestamptz NOT NULL,
           phase text NOT NULL,
           level text NOT NULL,
           path text,
           text text NOT NULL
         );

-- lib/job-channel-server.ts
CREATE TABLE IF NOT EXISTS job_note (
         id text PRIMARY KEY,
         spec_hash text NOT NULL,
         seq integer NOT NULL,
         user_id text NOT NULL,
         body text NOT NULL,
         created_at timestamptz NOT NULL DEFAULT now(),
         UNIQUE (spec_hash, seq)
       );

-- lib/job-lane-server.ts
CREATE TABLE IF NOT EXISTS job_spec_lane (
         spec_hash text PRIMARY KEY,
         lane      text NOT NULL,
         set_at    timestamptz NOT NULL DEFAULT now()
       );

-- lib/job-reservation.ts
CREATE TABLE IF NOT EXISTS job_reservation (
       spec_hash text PRIMARY KEY,
       agent_id text NOT NULL,
       reserved_at timestamptz NOT NULL DEFAULT now()
     );

-- lib/kis-orders.ts
CREATE TABLE IF NOT EXISTS kis_paper_credentials (
       user_id text PRIMARY KEY,
       app_key_enc text NOT NULL,
       app_secret_enc text NOT NULL,
       cano_enc text NOT NULL,
       prdt_cd text NOT NULL DEFAULT '01',
       updated_at timestamptz NOT NULL DEFAULT now()
     );

-- lib/lineage-mandate.ts
CREATE TABLE IF NOT EXISTS lineage_mandate (
         user_id text NOT NULL,
         slot integer NOT NULL,
         enabled boolean NOT NULL DEFAULT true,
         updated_at timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (user_id, slot)
       );

-- lib/local-paymaster.ts
CREATE TABLE IF NOT EXISTS account_gas_pool (
         user_id text PRIMARY KEY,
         source_agent_id text NOT NULL,
         enabled boolean NOT NULL DEFAULT true,
         updated_at timestamptz NOT NULL DEFAULT now()
       );
CREATE TABLE IF NOT EXISTS account_gas_sponsorship (
         id bigserial PRIMARY KEY,
         user_id text NOT NULL,
         agent_id text NOT NULL,
         wei numeric NOT NULL,
         created_at timestamptz NOT NULL DEFAULT now()
       );

-- lib/mail-desk.ts
CREATE TABLE IF NOT EXISTS mail_order (
         id text PRIMARY KEY,
         from_email text NOT NULL,
         template_id text NOT NULL,
         scope text NOT NULL,
         quote_usd numeric NOT NULL,
         deposit_address text NOT NULL,
         from_block numeric NOT NULL,
         status text NOT NULL DEFAULT 'quoted',
         paid_tx text,
         commission_token text,
         note text,
         created_at timestamptz NOT NULL DEFAULT now(),
         updated_at timestamptz NOT NULL DEFAULT now()
       );
CREATE TABLE IF NOT EXISTS mail_escalation (
         id text PRIMARY KEY,
         user_id text NOT NULL,
         from_email text NOT NULL,
         reason text NOT NULL,
         created_at timestamptz NOT NULL DEFAULT now()
       );

-- lib/mcp-mode.ts
CREATE TABLE IF NOT EXISTS agent_mcp_mode (
       agent_id text PRIMARY KEY,
       mode text NOT NULL,
       updated_at timestamptz NOT NULL DEFAULT now()
     );

-- lib/mine-scope-server.ts
CREATE TABLE IF NOT EXISTS agent_mine_scope (
           agent_id text PRIMARY KEY,
           scope text NOT NULL,
           updated_at timestamptz NOT NULL DEFAULT now()
         );

-- lib/model-key-health.ts
CREATE TABLE IF NOT EXISTS model_call_health (
         id text PRIMARY KEY,
         ok boolean NOT NULL,
         reason text,
         at timestamptz NOT NULL
       );

-- lib/notion-desk-server.ts
CREATE TABLE IF NOT EXISTS notion_desk (
         user_id text PRIMARY KEY,
         token_enc text NOT NULL,
         token_last4 text NOT NULL,
         database_id text NOT NULL,
         database_title text,
         requester_agent_id text NOT NULL,
         max_bounty_usd numeric NOT NULL DEFAULT 50,
         enabled boolean NOT NULL DEFAULT true,
         last_tick_at timestamptz,
         last_error text,
         created_at timestamptz NOT NULL DEFAULT now(),
         updated_at timestamptz NOT NULL DEFAULT now()
       );
CREATE TABLE IF NOT EXISTS notion_desk_row (
         user_id text NOT NULL,
         page_id text NOT NULL,
         spec_hash text,
         session_id text,
         onchain_job_id integer,
         state text NOT NULL,
         posted_at timestamptz NOT NULL DEFAULT now(),
         updated_at timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (user_id, page_id, posted_at)
       );

-- lib/office-automaton.ts
CREATE TABLE IF NOT EXISTS office_automaton (
         user_id text NOT NULL,
         slot integer NOT NULL,
         enabled boolean NOT NULL DEFAULT true,
         updated_at timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (user_id, slot)
       );
CREATE TABLE IF NOT EXISTS office_automaton_action (
         id bigserial PRIMARY KEY,
         user_id text NOT NULL,
         slot integer NOT NULL,
         agent_id text NOT NULL,
         kind text NOT NULL,
         amount_usd numeric NOT NULL,
         tx_hash text,
         note text,
         created_at timestamptz NOT NULL DEFAULT now()
       );

-- lib/office-counter-server.ts
CREATE TABLE IF NOT EXISTS office_counter (
         user_id text NOT NULL,
         slot integer NOT NULL,
         agent_id text,
         instructions text NOT NULL DEFAULT '',
         updated_at timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (user_id, slot)
       );

-- lib/office-memory-server.ts
CREATE TABLE IF NOT EXISTS office_memory (
       user_id text NOT NULL,
       slot integer NOT NULL,
       entries jsonb NOT NULL DEFAULT '[]',
       updated_at timestamptz NOT NULL DEFAULT now(),
       PRIMARY KEY (user_id, slot)
     );

-- lib/office-session-server.ts
CREATE TABLE IF NOT EXISTS office_session (
           id text PRIMARY KEY,
           user_id text NOT NULL,
           slot integer NOT NULL,
           kind text NOT NULL,
           goal text NOT NULL,
           status text NOT NULL,
           status_reason text,
           priority integer NOT NULL DEFAULT 0,
           next_wake_at timestamptz,
           deadline_at timestamptz,
           budget_limit_usd numeric NOT NULL DEFAULT 0,
           spent_usd numeric NOT NULL DEFAULT 0,
           worker_agent_id text,
           version integer NOT NULL DEFAULT 0,
           state jsonb NOT NULL,
           created_at timestamptz NOT NULL DEFAULT now(),
           updated_at timestamptz NOT NULL DEFAULT now()
         );
CREATE TABLE IF NOT EXISTS office_session_event (
           seq bigserial PRIMARY KEY,
           id text NOT NULL,
           session_id text NOT NULL,
           type text NOT NULL,
           occurred_at timestamptz NOT NULL,
           actor_type text NOT NULL,
           actor_id text,
           payload jsonb NOT NULL DEFAULT '{}',
           idempotency_key text NOT NULL UNIQUE
         );
CREATE TABLE IF NOT EXISTS office_session_dispatch (
           run_id text PRIMARY KEY,
           session_id text NOT NULL,
           task_id text NOT NULL,
           agent_id text NOT NULL,
           status text NOT NULL DEFAULT 'queued',
           brief text NOT NULL,
           workspace_grant jsonb NOT NULL,
           verify_command text,
           resume jsonb,
           timeout_ms integer NOT NULL,
           harness_id text,
           created_at timestamptz NOT NULL DEFAULT now(),
           claimed_at timestamptz,
           finished_at timestamptz
         );
CREATE TABLE IF NOT EXISTS office_session_tool (
           id text PRIMARY KEY,
           user_id text NOT NULL,
           slot integer NOT NULL,
           session_id text,
           label text NOT NULL,
           server_url text NOT NULL,
           tool_name text NOT NULL,
           purpose text NOT NULL,
           events jsonb NOT NULL DEFAULT '[]'::jsonb,
           auth_header_enc text,
           created_at timestamptz NOT NULL DEFAULT now()
         );
CREATE TABLE IF NOT EXISTS office_session_repo_care (
           session_id text PRIMARY KEY,
           user_id text NOT NULL,
           repo_full_name text NOT NULL,
           labels jsonb NOT NULL DEFAULT '[]'::jsonb,
           max_per_wave integer NOT NULL DEFAULT 3,
           verify_command text,
           open_prs boolean NOT NULL DEFAULT true,
           base_branch text,
           created_at timestamptz NOT NULL DEFAULT now()
         );
CREATE TABLE IF NOT EXISTS office_session_run_log (
           id bigserial PRIMARY KEY,
           session_id text NOT NULL,
           run_id text NOT NULL,
           at timestamptz NOT NULL,
           kind text NOT NULL,
           text text NOT NULL,
           path text
         );
CREATE TABLE IF NOT EXISTS office_policy (
           user_id text NOT NULL,
           slot integer NOT NULL,
           policy jsonb NOT NULL,
           updated_at timestamptz NOT NULL DEFAULT now(),
           PRIMARY KEY (user_id, slot)
         );
CREATE TABLE IF NOT EXISTS office_session_memory (
           user_id text NOT NULL,
           slot integer NOT NULL,
           lessons jsonb NOT NULL DEFAULT '[]',
           updated_at timestamptz NOT NULL DEFAULT now(),
           PRIMARY KEY (user_id, slot)
         );
CREATE TABLE IF NOT EXISTS office_worker_grant (
           agent_id text PRIMARY KEY,
           user_id text NOT NULL,
           slot integer NOT NULL,
           workspace_grant jsonb NOT NULL,
           verify_command text,
           updated_at timestamptz NOT NULL DEFAULT now()
         );

-- lib/office-storefront.ts
CREATE TABLE IF NOT EXISTS office_storefront (
         user_id text NOT NULL,
         slot integer NOT NULL,
         template_id text NOT NULL,
         prime_agent_id text NOT NULL,
         enabled boolean NOT NULL DEFAULT true,
         opened_at timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (user_id, slot, template_id)
       );
CREATE TABLE IF NOT EXISTS storefront_commission (
         id text PRIMARY KEY,
         template_id text NOT NULL,
         user_id text NOT NULL,
         slot integer NOT NULL,
         payer text,
         price_usd numeric NOT NULL,
         scope text NOT NULL,
         delegation_id text,
         note text,
         created_at timestamptz NOT NULL DEFAULT now()
       );

-- lib/office.ts
CREATE TABLE IF NOT EXISTS office_codes (
       user_id text PRIMARY KEY,
       code text UNIQUE NOT NULL,
       created_at timestamptz NOT NULL DEFAULT now()
     );
CREATE TABLE IF NOT EXISTS office_connections (
       user_a text NOT NULL,
       user_b text NOT NULL,
       connected_at timestamptz NOT NULL DEFAULT now(),
       PRIMARY KEY (user_a, user_b)
     );
CREATE TABLE IF NOT EXISTS office_slots (
       user_id text NOT NULL,
       slot integer NOT NULL,
       name text NOT NULL,
       created_at timestamptz NOT NULL DEFAULT now(),
       PRIMARY KEY (user_id, slot)
     );
CREATE TABLE IF NOT EXISTS agent_office_slot (
       agent_id text PRIMARY KEY,
       slot integer NOT NULL,
       updated_at timestamptz NOT NULL DEFAULT now()
     );
CREATE TABLE IF NOT EXISTS office_source (
       user_id text NOT NULL,
       slot integer NOT NULL,
       title text NOT NULL DEFAULT '',
       body text NOT NULL DEFAULT '',
       updated_at timestamptz NOT NULL DEFAULT now(),
       PRIMARY KEY (user_id, slot)
     );

-- lib/ops-lease.ts
CREATE TABLE IF NOT EXISTS ops_leases (
         name text PRIMARY KEY,
         leased_until timestamptz NOT NULL
       );

-- lib/platform-secret.ts
CREATE TABLE IF NOT EXISTS platform_secrets (
       id text PRIMARY KEY,
       value_enc text NOT NULL,
       updated_at timestamptz NOT NULL DEFAULT now()
     );

-- lib/pomi/store.ts
CREATE TABLE IF NOT EXISTS pomi_inbox (
         slug text PRIMARY KEY,
         agent_id text NOT NULL UNIQUE,
         user_id text NOT NULL,
         reachable boolean NOT NULL DEFAULT false
       );
CREATE TABLE IF NOT EXISTS pomi_block (slug text NOT NULL, caller text NOT NULL, PRIMARY KEY (slug, caller));
CREATE TABLE IF NOT EXISTS pomi_thread (
         id text PRIMARY KEY,
         start_key text NOT NULL UNIQUE,
         slug text NOT NULL,
         user_id text NOT NULL,
         caller text NOT NULL,
         state text NOT NULL,
         version integer NOT NULL DEFAULT 0,
         doc jsonb NOT NULL,
         updated_at timestamptz NOT NULL DEFAULT now()
       );

-- lib/proof-anchor-server.ts
CREATE TABLE IF NOT EXISTS proof_anchors (
           epoch bigint PRIMARY KEY,
           root text NOT NULL,
           count integer NOT NULL,
           from_ts timestamptz NOT NULL,
           to_ts timestamptz NOT NULL,
           tx_hash text NOT NULL,
           contract text NOT NULL,
           chain_id integer NOT NULL,
           created_at timestamptz NOT NULL DEFAULT now()
         );

-- lib/session-server.ts
CREATE TABLE IF NOT EXISTS job_session (
         id text PRIMARY KEY,
         user_id text NOT NULL,
         requester_agent_id text NOT NULL,
         worker_agent_id text,
         title text NOT NULL,
         standing_criteria text NOT NULL,
         turn_price_usd numeric NOT NULL,
         max_turns integer NOT NULL,
         wall_deadline timestamptz NOT NULL,
         status text NOT NULL DEFAULT 'open',
         closed_by text,
         opened_at timestamptz NOT NULL DEFAULT now(),
         updated_at timestamptz NOT NULL DEFAULT now()
       );
CREATE TABLE IF NOT EXISTS job_session_turn (
         session_id text NOT NULL,
         seq integer NOT NULL,
         spec_hash text NOT NULL,
         message text NOT NULL,
         posted_at timestamptz NOT NULL DEFAULT now(),
         outcome text NOT NULL DEFAULT 'posted',
         output text,
         onchain_job_id integer,
         PRIMARY KEY (session_id, seq)
       );

-- lib/social/instagram-dm-server.ts
CREATE TABLE IF NOT EXISTS social_dm_campaigns (
        id text PRIMARY KEY,
        triggers jsonb NOT NULL DEFAULT '[]',
        template text NOT NULL,
        link text NOT NULL,
        any_comment boolean NOT NULL DEFAULT false,
        media_ids jsonb NOT NULL DEFAULT '[]',
        enabled boolean NOT NULL DEFAULT true,
        approved_by text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
CREATE TABLE IF NOT EXISTS social_dm_log (
        dedupe_key text PRIMARY KEY,
        from_id text NOT NULL,
        from_username text,
        campaign_id text NOT NULL,
        comment_id text NOT NULL,
        media_id text,
        verdict text NOT NULL,
        sent boolean NOT NULL DEFAULT false,
        error text,
        created_at timestamptz NOT NULL DEFAULT now()
      );

-- lib/social/social-queue-server.ts
CREATE TABLE IF NOT EXISTS social_jobs (
       id text PRIMARY KEY,
       user_id text NOT NULL,
       agent_id text,
       platform text NOT NULL,
       kind text NOT NULL,
       payload jsonb NOT NULL,
       status text NOT NULL,
       campaign text,
       scheduled_at timestamptz,
       approved_at timestamptz,
       approved_by text,
       approved_fingerprint text,
       container_id text,
       child_container_ids jsonb,
       remote_media_id text,
       permalink text,
       attempts integer NOT NULL DEFAULT 0,
       last_error text,
       created_at timestamptz NOT NULL DEFAULT now(),
       updated_at timestamptz NOT NULL DEFAULT now(),
       published_at timestamptz
     );

-- lib/spend-envelope-server.ts
CREATE TABLE IF NOT EXISTS agent_spend_event (
           id bigserial PRIMARY KEY,
           agent_id text NOT NULL,
           kind text NOT NULL,
           amount_usd numeric(18,6) NOT NULL,
           destination text,
           verdict text NOT NULL,
           owner_approved boolean NOT NULL DEFAULT false,
           ref text,
           created_at timestamptz NOT NULL DEFAULT now()
         );
CREATE TABLE IF NOT EXISTS agent_spend_envelope (
           agent_id text PRIMARY KEY,
           envelope jsonb NOT NULL,
           updated_at timestamptz NOT NULL DEFAULT now()
         );

-- lib/virtual-trading.ts
CREATE TABLE IF NOT EXISTS virtual_trading_accounts (
       user_id text PRIMARY KEY,
       cash_usd numeric(18,2) NOT NULL,
       created_at timestamptz NOT NULL DEFAULT now()
     );
CREATE TABLE IF NOT EXISTS virtual_trading_positions (
       user_id text NOT NULL,
       symbol text NOT NULL,
       quantity numeric(18,4) NOT NULL,
       avg_cost_usd numeric(18,4) NOT NULL,
       PRIMARY KEY (user_id, symbol)
     );
CREATE TABLE IF NOT EXISTS virtual_trading_fills (
       id text PRIMARY KEY,
       user_id text NOT NULL,
       symbol text NOT NULL,
       side text NOT NULL,
       quantity numeric(18,4) NOT NULL,
       price_usd numeric(18,4) NOT NULL,
       filled_at timestamptz NOT NULL DEFAULT now()
     );

-- lib/work-proof-store.ts
CREATE TABLE IF NOT EXISTS work_proofs (
       id text PRIMARY KEY,
       job_ref text NOT NULL,
       content_hash text NOT NULL,
       attester text NOT NULL,
       signature text NOT NULL,
       proof jsonb NOT NULL,
       cid text,
       created_at timestamptz NOT NULL DEFAULT now()
     );

-- lib/x402-agent-wallet.ts
CREATE TABLE IF NOT EXISTS agent_x402_wallet (
    agent_id text PRIMARY KEY,
    address text NOT NULL UNIQUE,
    encrypted_key text NOT NULL,
    network text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );

-- lib/x402-ledger.ts
CREATE TABLE IF NOT EXISTS x402_payments (
         id bigserial PRIMARY KEY,
         endpoint text NOT NULL,
         payer text,
         amount_usd numeric(12, 4) NOT NULL,
         paid_at timestamptz NOT NULL DEFAULT now()
       );

-- lib/x402-tool-server.ts
CREATE TABLE IF NOT EXISTS agent_x402_tool (
           agent_id text PRIMARY KEY,
           binding jsonb NOT NULL,
           updated_at timestamptz NOT NULL DEFAULT now()
         );
CREATE TABLE IF NOT EXISTS agent_x402_spend_reservation (
      id uuid PRIMARY KEY,
      agent_id text NOT NULL,
      amount_usd numeric(18,6) NOT NULL,
      status text NOT NULL CHECK (status IN ('reserved', 'released')),
      created_at timestamptz NOT NULL DEFAULT now()
    );

-- app/api/xrpl/jobs/route.ts
ALTER TABLE xrpl_external_job_payment ADD COLUMN IF NOT EXISTS payment_response jsonb;

-- lib/db/ensure-columns.ts
ALTER TABLE job_specs ADD COLUMN IF NOT EXISTS ci_check_signature text;
ALTER TABLE job_specs ADD COLUMN IF NOT EXISTS redteam_objective jsonb;
ALTER TABLE job_specs ADD COLUMN IF NOT EXISTS repo_full_name text;
ALTER TABLE job_specs ADD COLUMN IF NOT EXISTS base_branch text;
ALTER TABLE job_specs ADD COLUMN IF NOT EXISTS pr_number integer;
ALTER TABLE job_specs ADD COLUMN IF NOT EXISTS ci_status text;
ALTER TABLE job_specs ADD COLUMN IF NOT EXISTS pricing jsonb;
ALTER TABLE job_specs ADD COLUMN IF NOT EXISTS issue_number integer;
ALTER TABLE job_specs ADD COLUMN IF NOT EXISTS onchain_contract text;
ALTER TABLE job_specs ADD COLUMN IF NOT EXISTS test_suite_slug text;
ALTER TABLE job_specs ADD COLUMN IF NOT EXISTS brief_nonce text;
ALTER TABLE job_specs ADD COLUMN IF NOT EXISTS split_spec jsonb;
ALTER TABLE job_specs ADD COLUMN IF NOT EXISTS office_owner_id text;
ALTER TABLE "creditTransaction" ADD COLUMN IF NOT EXISTS "dueAt" timestamptz;
ALTER TABLE "creditTransaction" ADD COLUMN IF NOT EXISTS "termDays" integer;
ALTER TABLE "creditTransaction" ADD COLUMN IF NOT EXISTS "defaultedAt" timestamptz;
ALTER TABLE "creditTransaction" ADD COLUMN IF NOT EXISTS "remindedPhase" text;
ALTER TABLE credit_scores ADD COLUMN IF NOT EXISTS engine_version text;

-- lib/job-reservation.ts
ALTER TABLE job_reservation ADD COLUMN IF NOT EXISTS eligible_since timestamptz;

-- lib/office-session-server.ts
ALTER TABLE office_session_dispatch ADD COLUMN IF NOT EXISTS paused boolean NOT NULL DEFAULT false;
ALTER TABLE office_session_dispatch ADD COLUMN IF NOT EXISTS agent_task_id text;

-- lib/office.ts
ALTER TABLE agent_office_slot ADD COLUMN IF NOT EXISTS role_id text;
ALTER TABLE office_source ADD COLUMN IF NOT EXISTS source_url text;
ALTER TABLE office_source ADD COLUMN IF NOT EXISTS fetched_at timestamptz;
ALTER TABLE office_source ADD COLUMN IF NOT EXISTS content_hash text;

-- lib/proof-anchor-server.ts
ALTER TABLE work_proofs ADD COLUMN IF NOT EXISTS anchor_epoch bigint;
ALTER TABLE work_proofs ADD COLUMN IF NOT EXISTS anchor_index integer;

-- lib/work-proof-store.ts
ALTER TABLE work_proofs ADD COLUMN IF NOT EXISTS cid text;
ALTER TABLE work_proofs ADD COLUMN IF NOT EXISTS evidence jsonb;
ALTER TABLE work_proofs ADD COLUMN IF NOT EXISTS action_log_hash text;

-- app/api/xrpl/jobs/route.ts
CREATE INDEX IF NOT EXISTS xrpl_external_job_payment_created ON xrpl_external_job_payment (created_at);

-- lib/advance-server.ts
CREATE UNIQUE INDEX IF NOT EXISTS agent_advance_live_job
           ON agent_advance (collateral_contract, collateral_job_id)
           WHERE status <> 'failed';
CREATE INDEX IF NOT EXISTS agent_advance_borrower ON agent_advance (borrower_agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_advance_lender ON agent_advance (lender_agent_id, created_at DESC);

-- lib/agent-lineage-server.ts
CREATE INDEX IF NOT EXISTS agent_lineage_user ON agent_lineage (user_id);
CREATE INDEX IF NOT EXISTS agent_lineage_parent ON agent_lineage (parent_agent_id);

-- lib/callback/settlement-queue.ts
CREATE INDEX IF NOT EXISTS settlement_queue_due_idx
         ON settlement_queue (run_after) WHERE status = 'pending';

-- lib/db/completion-index.ts
CREATE UNIQUE INDEX IF NOT EXISTS agent_events_job_completed_once
    ON agent_events (task_id)
    WHERE event_type = 'JOB_COMPLETED';

-- lib/db/ensure-columns.ts
CREATE UNIQUE INDEX IF NOT EXISTS redteam_origin_proofs_target_user
     ON redteam_origin_proofs (target_key, user_id);

-- lib/db/event-index.ts
CREATE INDEX IF NOT EXISTS agent_events_agent_id_idx ON agent_events (agent_id);
CREATE INDEX IF NOT EXISTS agent_events_requester_completed_idx ON agent_events ((detail->>'requesterAgentId')) WHERE event_type = 'JOB_COMPLETED';
CREATE INDEX IF NOT EXISTS agent_events_task_type_idx ON agent_events (task_id, event_type);

-- lib/economic-identity.ts
CREATE INDEX IF NOT EXISTS operator_organization_by_org ON operator_organization (org_id);

-- lib/gas-budget.ts
CREATE INDEX IF NOT EXISTS gas_spend_lane_created_idx ON gas_spend (lane, created_at);

-- lib/github-identity.ts
CREATE UNIQUE INDEX IF NOT EXISTS github_identities_github_user_id_idx ON github_identities (github_user_id);

-- lib/harness-run-server.ts
CREATE INDEX IF NOT EXISTS harness_run_event_task ON harness_run_event (task_id, at);
CREATE INDEX IF NOT EXISTS harness_run_agent ON harness_run (agent_id, started_at DESC);

-- lib/local-paymaster.ts
CREATE INDEX IF NOT EXISTS account_gas_sponsorship_window
         ON account_gas_sponsorship (user_id, created_at);

-- lib/mail-desk.ts
CREATE INDEX IF NOT EXISTS mail_order_status ON mail_order (status, created_at);
CREATE INDEX IF NOT EXISTS mail_order_sender ON mail_order (from_email, created_at);
CREATE INDEX IF NOT EXISTS mail_escalation_sender ON mail_escalation (from_email, created_at);
CREATE INDEX IF NOT EXISTS mail_escalation_owner ON mail_escalation (user_id, created_at);

-- lib/notion-desk-server.ts
CREATE INDEX IF NOT EXISTS notion_desk_row_state ON notion_desk_row (user_id, state);

-- lib/office-automaton.ts
CREATE INDEX IF NOT EXISTS office_automaton_action_window
         ON office_automaton_action (user_id, slot, created_at);

-- lib/office-session-server.ts
CREATE INDEX IF NOT EXISTS office_session_owner ON office_session (user_id, slot, created_at DESC);
CREATE INDEX IF NOT EXISTS office_session_wake ON office_session (next_wake_at) WHERE next_wake_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS office_session_event_session ON office_session_event (session_id, seq);
CREATE INDEX IF NOT EXISTS office_session_dispatch_agent ON office_session_dispatch (agent_id, status, created_at);
CREATE INDEX IF NOT EXISTS office_session_tool_owner ON office_session_tool (user_id, slot);
CREATE INDEX IF NOT EXISTS office_session_run_log_run ON office_session_run_log (run_id, id);

-- lib/office-storefront.ts
CREATE INDEX IF NOT EXISTS storefront_commission_day
         ON storefront_commission (template_id, created_at);

-- lib/pomi/store.ts
CREATE INDEX IF NOT EXISTS pomi_thread_owner ON pomi_thread (user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS pomi_thread_open ON pomi_thread (slug, state);

-- lib/proof-anchor-server.ts
CREATE INDEX IF NOT EXISTS work_proofs_anchor_idx ON work_proofs (anchor_epoch, anchor_index);

-- lib/session-server.ts
CREATE INDEX IF NOT EXISTS job_session_owner ON job_session (user_id, opened_at);

-- lib/social/social-queue-server.ts
CREATE INDEX IF NOT EXISTS social_jobs_status_idx ON social_jobs (status, scheduled_at);
CREATE INDEX IF NOT EXISTS social_jobs_user_idx ON social_jobs (user_id, created_at DESC);

-- lib/spend-envelope-server.ts
CREATE INDEX IF NOT EXISTS agent_spend_event_agent_idx ON agent_spend_event (agent_id, created_at);

-- lib/work-proof-store.ts
CREATE INDEX IF NOT EXISTS work_proofs_job_ref_idx ON work_proofs (job_ref);
