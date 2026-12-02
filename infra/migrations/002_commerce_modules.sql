-- YapeCool migration 002: customers, customer portal, catalog, inventory, sales and cash.
-- Run after infra/schema.sql. Test on staging and back up production before applying.
CREATE EXTENSION IF NOT EXISTS citext;
ALTER TABLE business_members DROP CONSTRAINT IF EXISTS business_members_role_check;
ALTER TABLE business_members ADD CONSTRAINT business_members_role_check CHECK (role IN ('owner','admin','manager','supervisor','cashier','reviewer','viewer'));

CREATE TABLE customers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES businesses(id),
 full_name text NOT NULL, document_type text CHECK (document_type IN ('dni','ruc','ce','passport','other')),
 document_number text, email citext, phone text, notes text,
 status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (business_id,id), UNIQUE (business_id,document_type,document_number)
);
CREATE INDEX idx_customers_business_name ON customers(business_id,full_name);

CREATE TABLE customer_portal_accounts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL, customer_id uuid NOT NULL,
 email citext NOT NULL, password_hash text NOT NULL,
 status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','locked','revoked')),
 email_verified_at timestamptz, last_login_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (business_id,customer_id) REFERENCES customers(business_id,id),
 UNIQUE (business_id,email), UNIQUE (business_id,customer_id)
);
CREATE INDEX idx_portal_accounts_email ON customer_portal_accounts(email);

CREATE TABLE product_categories (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES businesses(id),
 name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (business_id,id), UNIQUE (business_id,name)
);
CREATE TABLE products (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES businesses(id), category_id uuid,
 sku text, barcode text, name text NOT NULL, description text, unit text NOT NULL DEFAULT 'unidad',
 sale_price numeric(14,2) NOT NULL CHECK (sale_price >= 0), cost_price numeric(14,2) NOT NULL DEFAULT 0 CHECK (cost_price >= 0),
 track_stock boolean NOT NULL DEFAULT true, min_stock numeric(14,3) NOT NULL DEFAULT 0 CHECK (min_stock >= 0),
 status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (business_id,id), FOREIGN KEY (business_id,category_id) REFERENCES product_categories(business_id,id),
 UNIQUE (business_id,sku)
);
CREATE INDEX idx_products_business_name ON products(business_id,name);
CREATE INDEX idx_products_business_barcode ON products(business_id,barcode);

CREATE TABLE inventory_movements (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES businesses(id),
 branch_id uuid NOT NULL, product_id uuid NOT NULL,
 movement_type text NOT NULL CHECK (movement_type IN ('opening','purchase','sale','return','adjustment_in','adjustment_out','transfer_in','transfer_out')),
 quantity numeric(14,3) NOT NULL CHECK (quantity > 0), unit_cost numeric(14,2) CHECK (unit_cost IS NULL OR unit_cost >= 0),
 reference_type text, reference_id uuid, reason text, actor_user_id uuid REFERENCES users(id),
 occurred_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (business_id,branch_id) REFERENCES branches(business_id,id),
 FOREIGN KEY (business_id,product_id) REFERENCES products(business_id,id)
);
CREATE INDEX idx_inventory_movements_product ON inventory_movements(business_id,branch_id,product_id,occurred_at DESC);
CREATE TABLE inventory_balances (
 business_id uuid NOT NULL, branch_id uuid NOT NULL, product_id uuid NOT NULL,
 quantity_on_hand numeric(14,3) NOT NULL DEFAULT 0 CHECK (quantity_on_hand >= 0), updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (business_id,branch_id,product_id),
 FOREIGN KEY (business_id,branch_id) REFERENCES branches(business_id,id),
 FOREIGN KEY (business_id,product_id) REFERENCES products(business_id,id)
);

ALTER TABLE sales ADD COLUMN IF NOT EXISTS customer_id uuid;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS cashier_user_id uuid REFERENCES users(id);
ALTER TABLE sales ADD COLUMN IF NOT EXISTS sale_number text;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS subtotal numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS discount numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS tax numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS total numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS note text;
ALTER TABLE sales ADD CONSTRAINT sales_business_customer_fk FOREIGN KEY (business_id,customer_id) REFERENCES customers(business_id,id);
CREATE UNIQUE INDEX idx_sales_business_number ON sales(business_id,sale_number) WHERE sale_number IS NOT NULL;

CREATE TABLE sale_items (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL, sale_id uuid NOT NULL, product_id uuid NOT NULL,
 product_name_snapshot text NOT NULL, sku_snapshot text, quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
 unit_price numeric(14,2) NOT NULL CHECK (unit_price >= 0), unit_cost_snapshot numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_cost_snapshot >= 0),
 discount numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount >= 0), line_total numeric(14,2) NOT NULL CHECK (line_total >= 0),
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (business_id,sale_id) REFERENCES sales(business_id,id),
 FOREIGN KEY (business_id,product_id) REFERENCES products(business_id,id)
);
CREATE INDEX idx_sale_items_sale ON sale_items(business_id,sale_id);

CREATE TABLE cash_sessions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES businesses(id), branch_id uuid NOT NULL,
 cashier_user_id uuid NOT NULL REFERENCES users(id), opening_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (opening_amount >= 0),
 closing_amount numeric(14,2), expected_amount numeric(14,2), difference_amount numeric(14,2),
 status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','review')),
 opened_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz,
 FOREIGN KEY (business_id,branch_id) REFERENCES branches(business_id,id)
);
CREATE UNIQUE INDEX idx_cash_one_open_session ON cash_sessions(business_id,branch_id,cashier_user_id) WHERE status = 'open';
CREATE TABLE cash_movements (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES businesses(id), cash_session_id uuid NOT NULL REFERENCES cash_sessions(id),
 kind text NOT NULL CHECK (kind IN ('income','expense','withdrawal','deposit','adjustment')),
 amount numeric(14,2) NOT NULL CHECK (amount > 0), description text NOT NULL,
 actor_user_id uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_cash_movements_session ON cash_movements(business_id,cash_session_id,created_at);

-- Production: enable RLS for every tenant-owned table. Set tenant context only from trusted server-side claims.
