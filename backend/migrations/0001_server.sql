CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth_challenges (
  nonce_hash bytea PRIMARY KEY,
  address text NOT NULL,
  domain text NOT NULL,
  chain_id bigint NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash bytea PRIMARY KEY,
  address text NOT NULL,
  chain_id bigint NOT NULL,
  csrf_hash bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_sessions_expiry_idx ON auth_sessions (expires_at);

CREATE TABLE IF NOT EXISTS projects (
  project_id bytea PRIMARY KEY CHECK (octet_length(project_id) = 32),
  owner text NOT NULL,
  reviewers jsonb NOT NULL CHECK (jsonb_typeof(reviewers) = 'array' AND jsonb_array_length(reviewers) = 3),
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  conditions jsonb NOT NULL DEFAULT '{}'::jsonb,
  creation_tx_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  available_balance numeric(78, 0) NOT NULL DEFAULT 0,
  reserved_balance numeric(78, 0) NOT NULL DEFAULT 0,
  chain_exists boolean NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS reports (
  report_id bytea PRIMARY KEY CHECK (octet_length(report_id) = 32),
  project_id bytea NOT NULL REFERENCES projects(project_id),
  author text NOT NULL,
  report_hash bytea NOT NULL CHECK (octet_length(report_hash) = 32),
  title text NOT NULL,
  confidential_text text NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  agreed_amount numeric(78, 0),
  on_chain_amount numeric(78, 0),
  deadline bigint,
  approvals integer NOT NULL DEFAULT 0,
  rejections integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'submitted'
    CHECK (status IN ('submitted', 'pending', 'paid', 'rejected')),
  UNIQUE (project_id, report_id)
);
CREATE INDEX IF NOT EXISTS reports_project_submitted_idx ON reports (project_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS reports_author_submitted_idx ON reports (author, submitted_at DESC);

CREATE TABLE IF NOT EXISTS report_attachments (
  attachment_id uuid PRIMARY KEY,
  report_id bytea NOT NULL REFERENCES reports(report_id) ON DELETE CASCADE,
  original_name text NOT NULL,
  content_type text NOT NULL,
  byte_length bigint NOT NULL CHECK (byte_length > 0),
  storage_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS acceptance_intents (
  intent_id uuid PRIMARY KEY,
  project_id bytea NOT NULL REFERENCES projects(project_id),
  report_id bytea NOT NULL REFERENCES reports(report_id),
  agreed_amount numeric(78, 0) NOT NULL CHECK (agreed_amount > 0),
  deadline bigint NOT NULL,
  prepared_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  consumed_at timestamptz
);
CREATE INDEX IF NOT EXISTS acceptance_intents_lookup_idx
  ON acceptance_intents (project_id, report_id, created_at DESC);

CREATE TABLE IF NOT EXISTS report_votes (
  project_id bytea NOT NULL REFERENCES projects(project_id),
  report_id bytea NOT NULL REFERENCES reports(report_id),
  reviewer text NOT NULL,
  approved boolean NOT NULL,
  tx_hash text NOT NULL,
  log_index integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, report_id, reviewer)
);

CREATE TABLE IF NOT EXISTS chain_sync_cursors (
  chain_id bigint NOT NULL,
  contract_address text NOT NULL,
  deployment_start_block bigint NOT NULL,
  start_block_hash text NOT NULL,
  last_processed_block bigint NOT NULL,
  last_block_hash text NOT NULL,
  reset_detected boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, contract_address)
);

CREATE TABLE IF NOT EXISTS chain_events (
  chain_id bigint NOT NULL,
  contract_address text NOT NULL,
  tx_hash text NOT NULL,
  log_index integer NOT NULL,
  block_number bigint NOT NULL,
  block_hash text NOT NULL,
  event_name text NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (chain_id, contract_address, tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS chain_events_project_idx ON chain_events (chain_id, contract_address, block_number);
