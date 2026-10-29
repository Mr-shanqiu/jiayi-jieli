import { z } from "zod";

/**
 * 数据库迁移按文件名顺序执行，记录在 schema_migrations。
 * 设计原则：
 * - 历史与审计表只追加；资金/状态变更与审计、outbox 同事务。
 * - 时间戳使用 timestamptz；业务日期使用 date；金额使用 bigint 分。
 * - 手机号不存明文：ciphertext + 受控查找 HMAC。
 */
export const MIGRATIONS: Array<{ id: string; sql: string }> = [
  {
    id: "001_extensions_and_users",
    sql: `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_ciphertext text NOT NULL,
  phone_lookup_hmac text NOT NULL,
  nickname text NOT NULL,
  avatar_asset_id uuid,
  city_code text,
  adult_declared_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE','RESTRICTED','DELETION_PENDING','ANONYMIZED')),
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_nickname_length CHECK (char_length(nickname) BETWEEN 2 AND 30)
);
CREATE UNIQUE INDEX users_phone_lookup_hmac_key ON users (phone_lookup_hmac);

CREATE TABLE otp_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_lookup_hmac text NOT NULL,
  code_hash text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('LOGIN','REAUTH','CHANGE_PHONE_OLD','CHANGE_PHONE_NEW')),
  ip_hash text,
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  consumed_at timestamptz,
  delivery_status text NOT NULL DEFAULT 'PENDING' CHECK (delivery_status IN ('PENDING','SENT','FAILED')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otp_lookup_idx ON otp_challenges (phone_lookup_hmac, purpose, created_at DESC);
CREATE INDEX otp_ip_idx ON otp_challenges (ip_hash, created_at DESC);

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  csrf_secret_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  recent_auth_at timestamptz,
  device_label text,
  user_agent_hash text,
  ip_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions (user_id, created_at DESC);

CREATE TABLE staff_roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('REVIEWER','SUPPORT','FINANCE','SUPER_ADMIN')),
  granted_by uuid REFERENCES users(id),
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid REFERENCES users(id)
);
CREATE UNIQUE INDEX staff_roles_active_key ON staff_roles (user_id, role) WHERE revoked_at IS NULL;

CREATE TABLE staff_mfa (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  encrypted_secret text NOT NULL,
  verified_at timestamptz,
  recovery_code_hashes jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_ciphertext text NOT NULL,
  phone_ciphertext text NOT NULL,
  province_code text NOT NULL,
  city_code text NOT NULL,
  district_code text NOT NULL,
  detail_ciphertext text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX addresses_one_default ON addresses (user_id) WHERE is_default AND deleted_at IS NULL;
CREATE INDEX addresses_user_idx ON addresses (user_id, created_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE consent_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_type text NOT NULL CHECK (document_type IN ('USER_AGREEMENT','PRIVACY_POLICY','BORROW_RULES')),
  version text NOT NULL,
  text_sha256 text NOT NULL,
  body text,
  effective_at timestamptz NOT NULL DEFAULT now(),
  published_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_type, version)
);

CREATE TABLE consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_type text NOT NULL CHECK (document_type IN ('USER_AGREEMENT','PRIVACY_POLICY','BORROW_RULES')),
  document_version text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  context text NOT NULL DEFAULT 'REGISTER',
  order_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consents_user_idx ON consents (user_id, accepted_at DESC);

CREATE TABLE account_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('RECOVERY','DELETE')),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','APPROVED','REJECTED','COMPLETED')),
  reason text NOT NULL,
  blocking_items jsonb NOT NULL DEFAULT '[]'::jsonb,
  reviewed_by uuid REFERENCES users(id),
  resolution text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX account_requests_user_idx ON account_requests (user_id, created_at DESC);

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_key text NOT NULL,
  type text NOT NULL,
  title text NOT NULL,
  safe_body text NOT NULL,
  target_path text,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, event_key)
);
CREATE INDEX notifications_unread_idx ON notifications (user_id, created_at DESC) WHERE read_at IS NULL;

CREATE TABLE outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key text NOT NULL UNIQUE,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','PROCESSING','DONE','FAILED')),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_pending_idx ON outbox (state, available_at);

CREATE TABLE audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid,
  actor_type text NOT NULL DEFAULT 'USER' CHECK (actor_type IN ('USER','STAFF','SYSTEM','ANONYMOUS')),
  action text NOT NULL,
  resource_type text,
  resource_id text,
  reason text,
  before_digest text,
  after_digest text,
  request_id text,
  sensitive_access boolean NOT NULL DEFAULT false,
  ip_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_resource_idx ON audit_logs (resource_type, resource_id, created_at DESC);
CREATE INDEX audit_logs_actor_idx ON audit_logs (actor_id, created_at DESC);

CREATE TABLE idempotency_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_scope text NOT NULL,
  method text NOT NULL,
  route text NOT NULL,
  key text NOT NULL,
  request_hash text NOT NULL,
  status text NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS','COMPLETED','FAILED')),
  response_status integer,
  response_safe_json jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  UNIQUE (actor_scope, method, route, key)
);

CREATE TABLE rate_limits (
  scope_key text PRIMARY KEY,
  window_start timestamptz NOT NULL,
  count integer NOT NULL DEFAULT 0
);

CREATE TABLE scheduled_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_key text NOT NULL UNIQUE,
  job_type text NOT NULL,
  resource_id uuid,
  due_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','RUNNING','DONE','FAILED')),
  attempts integer NOT NULL DEFAULT 0,
  lease_until timestamptz,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scheduled_jobs_due_idx ON scheduled_jobs (state, due_at);
`,
  },
  {
    id: "002_dresses_and_assets",
    sql: `
CREATE TABLE assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('DRESS','AVATAR','HANDOVER','CLEANING','DISPUTE')),
  object_key text NOT NULL,
  processed_key text,
  mime_declared text,
  mime_detected text,
  bytes bigint,
  width integer,
  height integer,
  sha256 text,
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','PROCESSING','READY','REJECTED')),
  visibility text NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE','PUBLIC_DERIVATIVE')),
  rejection_reason text,
  linked_resource_type text,
  linked_resource_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX assets_owner_idx ON assets (owner_id, created_at DESC);
CREATE INDEX assets_pending_idx ON assets (state, created_at) WHERE state IN ('PENDING','PROCESSING');

ALTER TABLE users
  ADD CONSTRAINT users_avatar_asset_fk FOREIGN KEY (avatar_asset_id) REFERENCES assets(id) ON DELETE SET NULL;

CREATE TABLE dresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  approved_revision_id uuid,
  draft_revision_id uuid,
  accepting_requests boolean NOT NULL DEFAULT false,
  physical_state text NOT NULL DEFAULT 'READY'
    CHECK (physical_state IN ('READY','IN_CIRCULATION','CLEANING','QUARANTINED','RETIRED')),
  archived_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dresses_owner_idx ON dresses (owner_id, created_at DESC);

CREATE TABLE dress_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dress_id uuid NOT NULL REFERENCES dresses(id) ON DELETE CASCADE,
  revision_no integer NOT NULL,
  review_state text NOT NULL DEFAULT 'DRAFT' CHECK (review_state IN ('DRAFT','PENDING','APPROVED','REJECTED')),
  title text,
  category text CHECK (category IN ('WEDDING_DRESS','CHINESE_BRIDAL','TOAST_DRESS')),
  city_code text,
  story text,
  size_labels text[] NOT NULL DEFAULT '{}',
  measurements_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  condition_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  accessories_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  cleaning_cap_fen bigint,
  deposit_fen bigint,
  agreed_value_fen bigint,
  cleaning_instructions text,
  delivery_methods text[] NOT NULL DEFAULT '{}',
  photo_asset_ids uuid[] NOT NULL DEFAULT '{}',
  owner_declarations jsonb NOT NULL DEFAULT '{}'::jsonb,
  submitted_at timestamptz,
  review_reason text,
  reviewer_id uuid REFERENCES users(id),
  reviewed_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dress_id, revision_no)
);
ALTER TABLE dresses
  ADD CONSTRAINT dresses_approved_revision_fk FOREIGN KEY (approved_revision_id) REFERENCES dress_revisions(id) ON DELETE SET NULL;
ALTER TABLE dresses
  ADD CONSTRAINT dresses_draft_revision_fk FOREIGN KEY (draft_revision_id) REFERENCES dress_revisions(id) ON DELETE SET NULL;

CREATE TABLE dress_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dress_id uuid NOT NULL REFERENCES dresses(id) ON DELETE CASCADE,
  start_date date NOT NULL,
  end_date_exclusive date NOT NULL,
  reason text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date_exclusive > start_date)
);
CREATE INDEX dress_blocks_dress_idx ON dress_blocks (dress_id, start_date);

CREATE TABLE favorites (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dress_id uuid NOT NULL REFERENCES dresses(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, dress_id)
);

CREATE TABLE featured_dresses (
  dress_id uuid PRIMARY KEY REFERENCES dresses(id) ON DELETE CASCADE,
  sort_order integer NOT NULL DEFAULT 0,
  enabled boolean NOT NULL DEFAULT true,
  starts_at timestamptz,
  ends_at timestamptz
);

CREATE TABLE content_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dress_id uuid REFERENCES dresses(id) ON DELETE SET NULL,
  order_id uuid,
  reason_code text NOT NULL,
  text text,
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN','ASSIGNED','RESOLVED','DISMISSED')),
  assigned_to uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    id: "003_orders_reservations",
    sql: `
CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_no text NOT NULL UNIQUE,
  borrower_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  dress_id uuid NOT NULL REFERENCES dresses(id) ON DELETE RESTRICT,
  dress_revision_id uuid NOT NULL REFERENCES dress_revisions(id) ON DELETE RESTRICT,
  state text NOT NULL CHECK (state IN ('REQUESTED','AWAITING_PAYMENT','CONFIRMED','OUTBOUND','IN_USE','RETURNING','INSPECTING','CLEANING','COMPLETED','REJECTED','CANCELLED','EXPIRED')),
  version bigint NOT NULL DEFAULT 1,
  requested_at timestamptz NOT NULL DEFAULT now(),
  review_expires_at timestamptz NOT NULL,
  hold_expires_at timestamptz,
  use_start date NOT NULL,
  use_end date NOT NULL,
  occupied_start date NOT NULL,
  occupied_end_exclusive date NOT NULL,
  dispatch_by date NOT NULL,
  receive_by date NOT NULL,
  return_ship_by date NOT NULL,
  expected_return_at date NOT NULL,
  quote_snapshot_json jsonb NOT NULL,
  dress_snapshot_json jsonb NOT NULL,
  policy_snapshot_json jsonb NOT NULL,
  delivery_snapshot_ciphertext text,
  application_text_ciphertext text,
  optional_measurements_ciphertext text,
  cancellation_reason text,
  fulfilled_at timestamptz,
  financially_closed_at timestamptz,
  CHECK (owner_id <> borrower_id),
  CHECK (use_end >= use_start),
  CHECK (occupied_end_exclusive > occupied_start)
);
CREATE INDEX orders_borrower_idx ON orders (borrower_id, state);
CREATE INDEX orders_owner_idx ON orders (owner_id, state);
CREATE INDEX orders_dress_idx ON orders (dress_id, use_start);
CREATE INDEX orders_review_expiry_idx ON orders (review_expires_at) WHERE state = 'REQUESTED';
CREATE UNIQUE INDEX orders_one_active_per_dress_user ON orders (dress_id, borrower_id)
  WHERE state IN ('REQUESTED','AWAITING_PAYMENT','CONFIRMED','OUTBOUND','IN_USE','RETURNING','INSPECTING','CLEANING');

CREATE TABLE reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dress_id uuid NOT NULL REFERENCES dresses(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  start_date date NOT NULL,
  end_date_exclusive date NOT NULL,
  state text NOT NULL CHECK (state IN ('HOLD','CONFIRMED','ACTIVE','RELEASE_PENDING','RELEASED')),
  expires_at timestamptz,
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date_exclusive > start_date),
  UNIQUE (order_id)
);
`,
  },
  {
    id: "004_order_and_fund_tables",
    sql: `
CREATE TABLE handover_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  direction text NOT NULL CHECK (direction IN ('OUTBOUND','RETURN')),
  mode text NOT NULL CHECK (mode IN ('SHIPPING','SAME_CITY')),
  actor_id uuid NOT NULL REFERENCES users(id),
  carrier_code text,
  tracking_no text,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  verified_by uuid REFERENCES users(id),
  counterpart_confirmed_at timestamptz,
  asset_ids uuid[] NOT NULL DEFAULT '{}',
  note text,
  event_type text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX handover_order_idx ON handover_events (order_id, direction, created_at);

CREATE TABLE return_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('SHIPPING','SAME_CITY')),
  carrier_code text,
  prepaid_tracking_no text,
  pickup_start_at timestamptz,
  pickup_end_at timestamptz,
  meeting_instructions_ciphertext text,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PROVIDED','ACKNOWLEDGED')),
  owner_confirmed_at timestamptz,
  borrower_acknowledged_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE order_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_key text NOT NULL UNIQUE,
  from_state text,
  to_state text,
  event_type text NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('USER','STAFF','SYSTEM','PROVIDER')),
  actor_id uuid,
  reason text,
  data_redacted jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order_idx ON order_events (order_id, occurred_at);

CREATE TABLE inspections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  return_received_at timestamptz NOT NULL,
  deadline_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','PASSED','CLAIMED','TIMED_OUT')),
  inspected_by uuid REFERENCES users(id),
  inspected_at timestamptz,
  asset_ids uuid[] NOT NULL DEFAULT '{}',
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cleaning_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  submitted_by uuid NOT NULL REFERENCES users(id),
  merchant_name text,
  service_date date,
  actual_fen bigint,
  approved_fen bigint,
  invoice_asset_ids uuid[] NOT NULL DEFAULT '{}',
  submission_no integer NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','APPROVED','REJECTED','EXPIRED')),
  reviewer_id uuid REFERENCES users(id),
  reviewed_at timestamptz,
  correction_due_at timestamptz,
  note text,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cleaning_order_idx ON cleaning_records (order_id, submission_no);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  provider text NOT NULL,
  merchant_reference text NOT NULL UNIQUE,
  provider_transaction_id text,
  amount_fen bigint NOT NULL CHECK (amount_fen >= 0),
  currency text NOT NULL DEFAULT 'CNY',
  state text NOT NULL CHECK (state IN ('CREATED','PENDING','CLOSING','PAID','CLOSED','FAILED')),
  paid_at timestamptz,
  expires_at timestamptz NOT NULL,
  close_requested_at timestamptz,
  provider_checked_at timestamptz,
  metadata_redacted jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX payments_provider_txn_key ON payments (provider, provider_transaction_id)
  WHERE provider_transaction_id IS NOT NULL;
CREATE UNIQUE INDEX payments_one_open_per_order ON payments (order_id)
  WHERE state IN ('CREATED','PENDING','CLOSING');

CREATE TABLE payment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  external_event_key text NOT NULL,
  signature_verified boolean NOT NULL,
  payload_digest text NOT NULL,
  encrypted_payload_ref text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  processing_error text,
  UNIQUE (provider, external_event_key)
);

CREATE TABLE fund_components (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
  component_type text NOT NULL CHECK (component_type IN ('CLEANING','DEPOSIT')),
  received_fen bigint NOT NULL CHECK (received_fen >= 0),
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX fund_components_payment_type_key ON fund_components (payment_id, component_type);

CREATE TABLE fund_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  component_id uuid NOT NULL REFERENCES fund_components(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('REFUND','CLEANING_SETTLEMENT','COMPENSATION')),
  amount_fen bigint NOT NULL CHECK (amount_fen > 0),
  state text NOT NULL CHECK (state IN ('RESERVED','IN_FLIGHT','SUCCEEDED','RELEASED')),
  business_ref text NOT NULL UNIQUE,
  created_by uuid,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX fund_allocations_component_idx ON fund_allocations (component_id, state);

CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  payment_id uuid NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
  merchant_refund_no text NOT NULL UNIQUE,
  provider_refund_id text,
  total_fen bigint NOT NULL CHECK (total_fen > 0),
  state text NOT NULL CHECK (state IN ('REQUESTED','PROCESSING','SUCCEEDED','FAILED','UNKNOWN')),
  reason_code text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  succeeded_at timestamptz,
  retry_after timestamptz,
  last_error_code text,
  version bigint NOT NULL DEFAULT 1
);

CREATE TABLE refund_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_id uuid NOT NULL REFERENCES refunds(id) ON DELETE RESTRICT,
  allocation_id uuid NOT NULL UNIQUE REFERENCES fund_allocations(id) ON DELETE RESTRICT,
  component_type text NOT NULL CHECK (component_type IN ('CLEANING','DEPOSIT')),
  amount_fen bigint NOT NULL CHECK (amount_fen > 0)
);

CREATE TABLE settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  beneficiary_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  provider_reference text UNIQUE,
  amount_fen bigint NOT NULL CHECK (amount_fen > 0),
  type text NOT NULL CHECK (type IN ('CLEANING','COMPENSATION')),
  state text NOT NULL CHECK (state IN ('PENDING','PROCESSING','SUCCEEDED','FAILED','BLOCKED')),
  eligibility_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  succeeded_at timestamptz,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_group_id uuid NOT NULL,
  account_code text NOT NULL,
  debit_fen bigint NOT NULL DEFAULT 0 CHECK (debit_fen >= 0),
  credit_fen bigint NOT NULL DEFAULT 0 CHECK (credit_fen >= 0),
  payment_id uuid REFERENCES payments(id),
  allocation_id uuid REFERENCES fund_allocations(id),
  external_reference text,
  event_type text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((debit_fen > 0) <> (credit_fen > 0))
);
CREATE INDEX ledger_group_idx ON ledger_entries (transaction_group_id);

CREATE TABLE reconciliations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  business_date date NOT NULL,
  run_version integer NOT NULL DEFAULT 1,
  state text NOT NULL CHECK (state IN ('RUNNING','MATCHED','DIFFERENCES','FAILED')),
  totals_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  report_object_key text,
  checked_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, business_date, run_version)
);

CREATE TABLE reconciliation_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reconciliation_id uuid NOT NULL REFERENCES reconciliations(id) ON DELETE CASCADE,
  entity_type text NOT NULL,
  entity_id uuid,
  discrepancy_code text NOT NULL,
  expected_fen bigint,
  actual_fen bigint,
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN','RESOLVED','IGNORED')),
  resolution text
);
`,
  },
  {
    id: "005_disputes_policy_ops",
    sql: `
CREATE TABLE disputes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  opened_by uuid NOT NULL REFERENCES users(id),
  type text NOT NULL CHECK (type IN ('DAMAGE','LOSS','QUALITY','DELIVERY')),
  requested_fen bigint NOT NULL CHECK (requested_fen >= 0),
  reserved_deposit_fen bigint NOT NULL DEFAULT 0 CHECK (reserved_deposit_fen >= 0),
  state text NOT NULL CHECK (state IN ('OPEN','NEGOTIATING','AGREED','REFUNDING','RESOLVED','EXTERNAL_HOLD')),
  opened_at timestamptz NOT NULL DEFAULT now(),
  resolution_due_at timestamptz NOT NULL,
  resolution text,
  legal_hold_ref text,
  review_due_at timestamptz,
  version bigint NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX disputes_one_open_per_order ON disputes (order_id)
  WHERE state IN ('OPEN','NEGOTIATING','AGREED','REFUNDING');

CREATE TABLE dispute_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id uuid NOT NULL REFERENCES disputes(id) ON DELETE CASCADE,
  submitted_by uuid NOT NULL REFERENCES users(id),
  asset_ids uuid[] NOT NULL DEFAULT '{}',
  statement text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE dispute_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id uuid NOT NULL REFERENCES disputes(id) ON DELETE CASCADE,
  version_no integer NOT NULL,
  compensation_fen bigint NOT NULL DEFAULT 0 CHECK (compensation_fen >= 0),
  refund_fen bigint NOT NULL DEFAULT 0 CHECK (refund_fen >= 0),
  rationale text,
  borrower_accepted_at timestamptz,
  owner_accepted_at timestamptz,
  superseded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dispute_id, version_no)
);

CREATE TABLE policy_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text NOT NULL,
  version text NOT NULL,
  config_json jsonb NOT NULL,
  document_text text,
  effective_at timestamptz NOT NULL DEFAULT now(),
  published_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (type, version)
);

CREATE TABLE operational_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text NOT NULL,
  resource_type text,
  resource_id uuid,
  priority integer NOT NULL DEFAULT 100,
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN','ASSIGNED','RESOLVED','CANCELLED')),
  assigned_to uuid REFERENCES users(id),
  due_at timestamptz,
  resolution text,
  resolved_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX operational_cases_open_idx ON operational_cases (state, due_at) WHERE state IN ('OPEN','ASSIGNED');
`,
  },
  {
    id: "006_reservation_exclusion",
    sql: `
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE reservations
  ADD CONSTRAINT no_overlapping_reservations
  EXCLUDE USING gist (
    dress_id WITH =,
    daterange(start_date, end_date_exclusive, '[)') WITH &&
  ) WHERE (state IN ('HOLD','CONFIRMED','ACTIVE','RELEASE_PENDING'));
`,
  },
  {
    id: "007_staff_mfa_columns",
    sql: `
ALTER TABLE sessions ADD COLUMN staff_assurance_at timestamptz;
CREATE INDEX sessions_active_idx ON sessions (user_id, expires_at) WHERE revoked_at IS NULL;
`,
  },
  {
    id: "008_otp_phone_ciphertext",
    sql: `
-- 登录成功后需按查找 HMAC 找回手机号以创建/匹配用户；保存密文而非明文。
ALTER TABLE otp_challenges ADD COLUMN phone_ciphertext text;
CREATE INDEX otp_ciphertext_lookup_idx ON otp_challenges (phone_lookup_hmac, created_at DESC)
  WHERE phone_ciphertext IS NOT NULL;
`,
  },
  {
    id: "009_fund_immutability",
    sql: `
-- 资金事实只追加：账本行不可改、不可删（AC-063）。
CREATE OR REPLACE FUNCTION ledger_entries_block_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries 只允许追加，纠错必须写冲正分录';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_entries_no_update
  BEFORE UPDATE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entries_block_mutation();
CREATE TRIGGER ledger_entries_no_delete
  BEFORE DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entries_block_mutation();

-- 实收与分配金额是不可变事实；退款/结算只能新增记录，改金额一律拒绝。
CREATE OR REPLACE FUNCTION fund_amount_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.received_fen <> OLD.received_fen OR NEW.component_type <> OLD.component_type
     OR NEW.payment_id <> OLD.payment_id THEN
    RAISE EXCEPTION 'fund_components 的实收金额与归属不可修改';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER fund_components_immutable_amount
  BEFORE UPDATE ON fund_components
  FOR EACH ROW EXECUTE FUNCTION fund_amount_immutable();

CREATE OR REPLACE FUNCTION fund_allocation_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.amount_fen <> OLD.amount_fen OR NEW.component_id <> OLD.component_id
     OR NEW.kind <> OLD.kind OR NEW.business_ref <> OLD.business_ref THEN
    RAISE EXCEPTION 'fund_allocations 的金额与业务标识不可修改';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER fund_allocations_immutable_amount
  BEFORE UPDATE ON fund_allocations
  FOR EACH ROW EXECUTE FUNCTION fund_allocation_immutable();

-- 退款金额与业务号同样不可改；状态推进由服务层在事务内完成。
CREATE OR REPLACE FUNCTION refund_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.total_fen <> OLD.total_fen OR NEW.merchant_refund_no <> OLD.merchant_refund_no
     OR NEW.payment_id <> OLD.payment_id THEN
    RAISE EXCEPTION 'refunds 的金额与业务号不可修改';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER refunds_immutable_amount
  BEFORE UPDATE ON refunds
  FOR EACH ROW EXECUTE FUNCTION refund_immutable();

-- 退款重试与对账队列按状态 + 重试时间扫描。
CREATE INDEX refunds_retry_idx ON refunds (state, retry_after) WHERE state IN ('REQUESTED','PROCESSING','UNKNOWN');
CREATE INDEX refunds_order_idx ON refunds (order_id, requested_at DESC);
CREATE INDEX settlements_state_idx ON settlements (state, created_at);
CREATE INDEX payments_order_idx ON payments (order_id, created_at DESC);
`,
  },
  {
    id: "010_dispute_negotiation",
    sql: `
-- 争议协商（T-12）：方案必须能追溯到提出人与方案版本，才能判断“双方接受的是同一版”。
ALTER TABLE dispute_proposals ADD COLUMN proposed_by uuid REFERENCES users(id);
ALTER TABLE dispute_proposals ADD COLUMN proposed_by_role text CHECK (proposed_by_role IN ('OWNER','BORROWER','STAFF'));
ALTER TABLE dispute_proposals ADD COLUMN borrower_accepted_version integer;
ALTER TABLE dispute_proposals ADD COLUMN owner_accepted_version integer;
ALTER TABLE dispute_proposals ADD COLUMN borrower_accepted_fen bigint;
ALTER TABLE dispute_proposals ADD COLUMN owner_accepted_fen bigint;

-- 法律保全必须记录双人复核：谁能单独扩大冻结都要留下第二人。
ALTER TABLE disputes ADD COLUMN legal_hold_scope text;
ALTER TABLE disputes ADD COLUMN legal_hold_recorded_by uuid REFERENCES users(id);
ALTER TABLE disputes ADD COLUMN legal_hold_reviewed_by uuid REFERENCES users(id);
ALTER TABLE disputes ADD COLUMN legal_hold_reviewed_at timestamptz;
ALTER TABLE disputes ADD COLUMN legal_hold_review_due_at timestamptz;

-- 质量责任结论（BR-06）：核验后可能免收清洗费、全退押金；必须可追溯到核验人与依据。
ALTER TABLE orders ADD COLUMN quality_case_state text;
ALTER TABLE orders ADD COLUMN quality_case_resolution text;
ALTER TABLE orders ADD COLUMN quality_case_resolved_by uuid REFERENCES users(id);
ALTER TABLE orders ADD COLUMN quality_case_resolved_at timestamptz;

CREATE INDEX disputes_due_idx ON disputes (state, resolution_due_at)
  WHERE state IN ('OPEN','NEGOTIATING','AGREED','REFUNDING');
CREATE INDEX dispute_proposals_dispute_idx ON dispute_proposals (dispute_id, version_no DESC);
`,
  },
  {
    id: "011_admin_console",
    sql: `
-- 双人复核（T-13）：首人提交提案，另一名具备相应权限且不是提交人的人员批准后执行。
-- payload 统一加密保存（可能含未公开的规则文本或人员信息），执行时在服务端解密。
CREATE TABLE approval_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action_type text NOT NULL CHECK (action_type IN ('STAFF_ROLE_CHANGE','POLICY_PUBLISH')),
  resource_id uuid,
  payload_encrypted text NOT NULL,
  reason text NOT NULL,
  requested_by uuid NOT NULL REFERENCES users(id),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','APPROVED','REJECTED','EXPIRED','EXECUTED')),
  approved_by uuid REFERENCES users(id),
  decision_reason text,
  expires_at timestamptz NOT NULL,
  executed_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approval_requests_pending_idx ON approval_requests (state, created_at DESC);

-- 用户限制（AC-014）：只阻断新申请/新发布；存量履约、退款查看与申诉不受影响。
CREATE TABLE user_restrictions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  scope text NOT NULL DEFAULT 'NEW_BUSINESS' CHECK (scope IN ('NEW_BUSINESS')),
  reason text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz,
  lifted_at timestamptz,
  lifted_by uuid REFERENCES users(id),
  lifted_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_restrictions_active_idx ON user_restrictions (user_id, created_at DESC) WHERE lifted_at IS NULL;

CREATE INDEX audit_logs_action_idx ON audit_logs (action, created_at DESC);

-- 第二因素验证失败计数（用于限速；成功验证后清零）。
ALTER TABLE staff_mfa ADD COLUMN failed_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE staff_mfa ADD COLUMN last_failed_at timestamptz;
`,
  },
  {
    id: "012_lender_identity_verification",
    sql: `
-- 出借人实名登记（PRD PG-10 / D-15：登记为"声明 + 证件号留档"，不宣称已完成官方核验）。
-- 姓名与证件号加密保存，另存摘要用于同证件号查重；对外只暴露状态与脱敏信息。
CREATE TABLE lender_identities (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  legal_name_ciphertext text NOT NULL,
  id_number_ciphertext text NOT NULL,
  id_number_digest text NOT NULL UNIQUE,
  id_type text NOT NULL DEFAULT 'CN_ID' CHECK (id_type IN ('CN_ID')),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','VERIFIED','REJECTED')),
  review_reason text,
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX lender_identities_state_idx ON lender_identities (state, submitted_at DESC);
`,
  },
];

const migrationSchema = z.object({ id: z.string(), sql: z.string() });
MIGRATIONS.forEach((migration) => migrationSchema.parse(migration));
