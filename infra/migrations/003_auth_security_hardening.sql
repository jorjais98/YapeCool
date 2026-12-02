-- YapeCool migration 003: authentication, tenancy hardening (RLS), idempotency,
-- invitations, integration keys, reconciliation metadata and immutability guards.

-- Helper: trusted tenant context, set per transaction by the API (SET LOCAL semantics).
CREATE OR REPLACE FUNCTION app_current_business() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.business_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;

-- ---------- Users & businesses ----------
ALTER TABLE users
  ADD COLUMN password_hash text,
  ADD COLUMN google_sub text UNIQUE,
  ADD COLUMN email_verified_at timestamptz,
  ADD COLUMN avatar_url text,
  ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  ADD COLUMN failed_login_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN locked_until timestamptz,
  ADD COLUMN last_login_at timestamptz,
  ADD COLUMN session_version integer NOT NULL DEFAULT 0,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE users ADD CONSTRAINT users_has_credential CHECK (password_hash IS NOT NULL OR google_sub IS NOT NULL);

ALTER TABLE businesses
  ADD COLUMN slug citext UNIQUE,
  ADD COLUMN timezone text NOT NULL DEFAULT 'America/Lima',
  ADD COLUMN currency char(3) NOT NULL DEFAULT 'PEN',
  ADD COLUMN allow_backorder boolean NOT NULL DEFAULT false,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
UPDATE businesses SET slug = 'n-' || substr(replace(id::text,'-',''),1,10) WHERE slug IS NULL;
ALTER TABLE businesses ALTER COLUMN slug SET NOT NULL;
ALTER TABLE businesses ADD CONSTRAINT businesses_slug_format CHECK (slug::text ~ '^[a-z0-9][a-z0-9-]{2,60}$');

CREATE TRIGGER trg_users_updated BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_businesses_updated BEFORE UPDATE ON businesses FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_customers_updated BEFORE UPDATE ON customers FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_products_updated BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------- Integrity fixes on earlier tables ----------
ALTER TABLE branches ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive'));
ALTER TABLE branches ADD COLUMN address text;
ALTER TABLE branches ADD CONSTRAINT branches_business_name_key UNIQUE (business_id, name);

ALTER TABLE cash_sessions ADD CONSTRAINT cash_sessions_business_id_key UNIQUE (business_id, id);
ALTER TABLE cash_movements DROP CONSTRAINT cash_movements_cash_session_id_fkey;
ALTER TABLE cash_movements ADD CONSTRAINT cash_movements_session_fk
  FOREIGN KEY (business_id, cash_session_id) REFERENCES cash_sessions(business_id, id);
ALTER TABLE sale_items ADD CONSTRAINT sale_items_business_fk FOREIGN KEY (business_id) REFERENCES businesses(id);
ALTER TABLE customer_portal_accounts ADD CONSTRAINT portal_accounts_business_fk FOREIGN KEY (business_id) REFERENCES businesses(id);

-- ---------- Sales / payments metadata ----------
ALTER TABLE sales
  ADD COLUMN payment_method text CHECK (payment_method IN ('cash','yape','plin','transfer','card','other')),
  ADD COLUMN paid_at timestamptz,
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN cancel_reason text;
CREATE INDEX idx_sales_business_customer ON sales(business_id, customer_id, created_at DESC);
CREATE INDEX idx_sales_business_ref ON sales(business_id, external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX idx_sale_items_product ON sale_items(business_id, product_id);

ALTER TABLE payment_events
  ADD COLUMN reference text,
  ADD COLUMN raw_payload jsonb,
  ADD CONSTRAINT payment_events_status_chk CHECK (processing_status IN ('received','processed','needs_review','ignored','rejected'));

ALTER TABLE payments
  ADD COLUMN provider text,
  ADD COLUMN reference text,
  ADD COLUMN reviewed_by uuid REFERENCES users(id),
  ADD COLUMN reviewed_at timestamptz,
  ADD COLUMN review_reason text;
-- A sale can have at most one confirmed (full) payment.
CREATE UNIQUE INDEX uq_payments_one_confirmed_per_sale ON payments(business_id, sale_id) WHERE status = 'confirmed' AND sale_id IS NOT NULL;
CREATE INDEX idx_payments_sale ON payments(business_id, sale_id);

-- ---------- New tables ----------
CREATE TABLE business_counters (
  business_id uuid NOT NULL REFERENCES businesses(id), name text NOT NULL, value bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (business_id, name)
);

CREATE TABLE staff_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES businesses(id),
  email citext NOT NULL, role text NOT NULL CHECK (role IN ('admin','manager','supervisor','cashier','reviewer','viewer')),
  token_hash text NOT NULL UNIQUE, invited_by uuid REFERENCES users(id),
  expires_at timestamptz NOT NULL, accepted_at timestamptz, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_staff_invitations_business ON staff_invitations(business_id, created_at DESC);

CREATE TABLE customer_portal_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL, customer_id uuid NOT NULL,
  email citext NOT NULL, token_hash text NOT NULL UNIQUE, invited_by uuid REFERENCES users(id),
  expires_at timestamptz NOT NULL, accepted_at timestamptz, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id)
);

-- Webhook / API credentials. Secret is stored encrypted (AES-256-GCM) by the API, never in clear text.
CREATE TABLE integration_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES businesses(id),
  label text NOT NULL, secret_enc text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  last_used_at timestamptz, created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
);
CREATE INDEX idx_integration_keys_business ON integration_keys(business_id);

CREATE TABLE idempotency_keys (
  business_id uuid NOT NULL REFERENCES businesses(id), scope text NOT NULL, key text NOT NULL,
  request_hash text NOT NULL, response_status integer, response_body jsonb, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, scope, key)
);

-- ---------- Immutability guards (append-only ledgers) ----------
CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% on % is not allowed: table is append-only', TG_OP, TG_TABLE_NAME USING ERRCODE = '42501'; END $$;
CREATE TRIGGER trg_audit_immutable BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER trg_inventory_movements_immutable BEFORE UPDATE OR DELETE ON inventory_movements FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ---------- Row Level Security: tenant isolation on every tenant-owned table ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'branches','payment_accounts','devices','sales','payment_events','payments','transactions','audit_logs',
    'customers','customer_portal_accounts','product_categories','products','inventory_movements','inventory_balances',
    'sale_items','cash_sessions','cash_movements','business_counters','staff_invitations','customer_portal_invitations','idempotency_keys'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (business_id = app_current_business()) WITH CHECK (business_id = app_current_business())', t);
  END LOOP;
END $$;
