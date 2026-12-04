-- AKBEL AI Director: isolated persistence layer.
-- This migration creates only the akbel_ai schema and does not alter operational tables.
BEGIN;
CREATE SCHEMA IF NOT EXISTS akbel_ai;

CREATE TABLE IF NOT EXISTS akbel_ai.conversations (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('telegram','web')),
  external_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('owner','finance','sales_manager','warehouse_operator','auditor')),
  locale TEXT NOT NULL DEFAULT 'uz-Cyrl',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed','blocked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (channel, external_user_id)
);

CREATE TABLE IF NOT EXISTS akbel_ai.messages (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id BIGINT NOT NULL REFERENCES akbel_ai.conversations(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound','system')),
  content TEXT NOT NULL,
  redacted_content TEXT,
  provider TEXT,
  model TEXT,
  prompt_version TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_conversation_created_idx ON akbel_ai.messages(conversation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS akbel_ai.tool_runs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id BIGINT REFERENCES akbel_ai.conversations(id) ON DELETE SET NULL,
  actor_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  risk_class TEXT NOT NULL CHECK (risk_class IN ('read','draft','approval_required','blocked')),
  status TEXT NOT NULL CHECK (status IN ('started','succeeded','failed','rejected')),
  input_digest TEXT NOT NULL,
  output_digest TEXT,
  source_watermark JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_code TEXT,
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tool_runs_created_idx ON akbel_ai.tool_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS tool_runs_actor_idx ON akbel_ai.tool_runs(actor_id, created_at DESC);

CREATE TABLE IF NOT EXISTS akbel_ai.approval_requests (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requester_id TEXT NOT NULL,
  approver_id TEXT,
  action_type TEXT NOT NULL,
  risk_class TEXT NOT NULL CHECK (risk_class IN ('approval_required','blocked')),
  payload JSONB NOT NULL,
  payload_sha256 CHAR(64) NOT NULL,
  reason TEXT NOT NULL,
  evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired','executed','failed','cancelled')),
  idempotency_key TEXT NOT NULL UNIQUE,
  approval_token_hash CHAR(64),
  expires_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ,
  executed_at TIMESTAMPTZ,
  execution_result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (approver_id IS NULL OR approver_id <> requester_id)
);
CREATE INDEX IF NOT EXISTS approvals_status_expiry_idx ON akbel_ai.approval_requests(status, expires_at);
CREATE INDEX IF NOT EXISTS approvals_created_idx ON akbel_ai.approval_requests(created_at DESC);

CREATE TABLE IF NOT EXISTS akbel_ai.insights (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('sales','finance','customers','warehouse','procurement','logistics','marketing','risk')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  recommendation JSONB,
  evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  confidence NUMERIC(5,4) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  confidence_label TEXT NOT NULL CHECK (confidence_label IN ('verified','calculated','forecast','incomplete')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','dismissed','completed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS insights_open_created_idx ON akbel_ai.insights(status, created_at DESC);

CREATE TABLE IF NOT EXISTS akbel_ai.alerts (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  alert_type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info','warning','critical')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  acknowledged_by TEXT,
  acknowledged_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS alerts_unack_created_idx ON akbel_ai.alerts(acknowledged_at, severity, created_at DESC);

CREATE TABLE IF NOT EXISTS akbel_ai.daily_reports (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report_date DATE NOT NULL,
  report_type TEXT NOT NULL DEFAULT 'executive_daily',
  content JSONB NOT NULL,
  source_watermark JSONB NOT NULL DEFAULT '{}'::jsonb,
  reconciliation_status TEXT NOT NULL CHECK (reconciliation_status IN ('verified','warning','incomplete')),
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (report_date, report_type)
);

CREATE TABLE IF NOT EXISTS akbel_ai.settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS akbel_ai.usage_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  conversation_id BIGINT REFERENCES akbel_ai.conversations(id) ON DELETE SET NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  estimated_cost_usd NUMERIC(12,6) NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_events_created_idx ON akbel_ai.usage_events(created_at DESC);
COMMIT;
