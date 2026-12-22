-- O schema mantém registros legados sem filial; o app cria Nordeschina para recebê-los quando ainda não há matriz ativa.
CREATE TABLE IF NOT EXISTS branches (
  id text PRIMARY KEY,
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'FILIAL' CHECK(kind IN ('MATRIZ','FILIAL')),
  address text NOT NULL DEFAULT '',
  logo_url text NOT NULL DEFAULT '',
  brand_color text NOT NULL DEFAULT '#b94719' CHECK(brand_color ~ '^#[0-9A-Fa-f]{6}$'),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS branches_name_lower_uq ON branches(lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS branches_single_matrix_uq ON branches((kind)) WHERE kind='MATRIZ' AND active;
CREATE TABLE IF NOT EXISTS users (id text PRIMARY KEY, name text NOT NULL, email text UNIQUE NOT NULL, password_hash text NOT NULL, role text NOT NULL CHECK(role IN ('ADM_MASTER','ADM','OPERADOR','COMPRADOR')), active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK(role IN ('ADM_MASTER','ADM','OPERADOR','COMPRADOR','NUTRICIONISTA'));
CREATE TABLE IF NOT EXISTS user_branches (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  branch_id text NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,branch_id)
);
CREATE TABLE IF NOT EXISTS branch_settings (branch_id text PRIMARY KEY REFERENCES branches(id), auto_min_requests boolean NOT NULL DEFAULT true, allow_manual_in_sales boolean NOT NULL DEFAULT true);
CREATE TABLE IF NOT EXISTS sessions (token text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id), expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS items (id text PRIMARY KEY, name text NOT NULL, category text NOT NULL CHECK(category IN ('Embalagens','Proteínas','Hortifrúti','Mercearia','Bebidas','Molhos','Limpeza','Descartáveis')), unit text NOT NULL CHECK(unit IN ('un','kg','g','L','ml','cx','pct')), current_stock numeric(14,3) NOT NULL CHECK(current_stock>=0), min_stock numeric(14,3) NOT NULL CHECK(min_stock>=0), ideal_stock numeric(14,3) NOT NULL CHECK(ideal_stock>=min_stock), deduction_mode text NOT NULL CHECK(deduction_mode IN ('AUTO','MANUAL')), active boolean NOT NULL DEFAULT true, updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE items ADD COLUMN IF NOT EXISTS pdv_code text;
DROP INDEX IF EXISTS items_pdv_code_uq;
CREATE TABLE IF NOT EXISTS category_catalog (name text PRIMARY KEY);
CREATE UNIQUE INDEX IF NOT EXISTS category_catalog_lower_name_idx ON category_catalog(lower(name));
CREATE TABLE IF NOT EXISTS branch_categories (
  branch_id text NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  name text NOT NULL REFERENCES category_catalog(name),
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY(branch_id,name)
);
CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY);
WITH initialized AS (INSERT INTO schema_migrations(id) VALUES ('categories_v1') ON CONFLICT DO NOTHING RETURNING id)
INSERT INTO category_catalog(name) SELECT name FROM (VALUES ('Embalagens'),('Proteínas'),('Hortifrúti'),('Mercearia'),('Bebidas'),('Molhos'),('Limpeza'),('Descartáveis')) AS defaults(name) WHERE EXISTS (SELECT 1 FROM initialized) ON CONFLICT DO NOTHING;
ALTER TABLE items DROP CONSTRAINT IF EXISTS items_category_check;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'items'::regclass AND conname = 'items_category_fk') THEN
    ALTER TABLE items ADD CONSTRAINT items_category_fk FOREIGN KEY (category) REFERENCES category_catalog(name);
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS catalog_products (id text PRIMARY KEY, name text NOT NULL, pdv_code text NOT NULL, price_cents integer CHECK(price_cents >= 0), kind text NOT NULL CHECK(kind IN ('PRODUCT','COMBO')), active boolean NOT NULL DEFAULT true);
CREATE TABLE IF NOT EXISTS catalog_combo_options (combo_id text NOT NULL REFERENCES catalog_products(id), product_id text NOT NULL REFERENCES catalog_products(id), price_cents integer CHECK(price_cents >= 0), PRIMARY KEY(combo_id, product_id), CHECK(combo_id <> product_id));
CREATE TABLE IF NOT EXISTS recipes (id text PRIMARY KEY, name text NOT NULL, consumer_code text NOT NULL);
ALTER TABLE recipes ADD COLUMN IF NOT EXISTS review_required boolean NOT NULL DEFAULT false;
ALTER TABLE recipes ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;
ALTER TABLE recipes ADD COLUMN IF NOT EXISTS additional_cost_cents integer CHECK(additional_cost_cents IS NULL OR additional_cost_cents >= 0);
ALTER TABLE recipes ADD COLUMN IF NOT EXISTS yield_quantity numeric(14,3) CHECK(yield_quantity IS NULL OR yield_quantity > 0);
ALTER TABLE recipes ADD COLUMN IF NOT EXISTS sale_price_cents integer CHECK(sale_price_cents IS NULL OR sale_price_cents >= 0);
CREATE TABLE IF NOT EXISTS recipe_items (recipe_id text REFERENCES recipes(id) ON DELETE CASCADE, item_id text REFERENCES items(id), quantity numeric(14,3) NOT NULL CHECK(quantity>0), PRIMARY KEY(recipe_id,item_id));
ALTER TABLE recipe_items ADD COLUMN IF NOT EXISTS cost_cents integer CHECK(cost_cents >= 0);
CREATE TABLE IF NOT EXISTS sales_deductions (id text PRIMARY KEY, channel text NOT NULL CHECK(channel IN ('MenuDino','99Food','iFood')), external_id text NOT NULL, lines jsonb NOT NULL, user_id text REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE sales_deductions ADD COLUMN IF NOT EXISTS channels jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE sales_deductions DROP CONSTRAINT IF EXISTS sales_deductions_channel_check;
ALTER TABLE sales_deductions ADD CONSTRAINT sales_deductions_channel_check CHECK(channel IN ('Consumer','MenuDino','99Food','iFood'));
CREATE TABLE IF NOT EXISTS purchase_requests (id text PRIMARY KEY, item_id text NOT NULL REFERENCES items(id), request_type text NOT NULL CHECK(request_type IN ('BUY_ITEM','LOW_STOCK_X','AUTO_MIN_STOCK')), reported_remaining_qty numeric(14,3) CHECK(reported_remaining_qty>=0), suggested_qty numeric(14,3) NOT NULL CHECK(suggested_qty>=0), priority text NOT NULL CHECK(priority IN ('NORMAL','URGENTE')), notes text NOT NULL DEFAULT '', status text NOT NULL CHECK(status IN ('PENDING','IN_CART','BOUGHT','CANCELED')), requested_by_user_id text REFERENCES users(id), claimed_by_user_id text REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS locations (id text PRIMARY KEY, name text NOT NULL, type text NOT NULL CHECK(type IN ('Atacarejo','Supermercado','Distribuidora','Açougue','Embalagens','Hortifrúti')), neighborhood_city text NOT NULL, notes text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE locations DROP CONSTRAINT IF EXISTS locations_type_check;
ALTER TABLE locations ADD COLUMN IF NOT EXISTS address text NOT NULL DEFAULT '';
ALTER TABLE locations ADD COLUMN IF NOT EXISTS latitude double precision;
ALTER TABLE locations ADD COLUMN IF NOT EXISTS longitude double precision;
CREATE TABLE IF NOT EXISTS purchases (id text PRIMARY KEY, location_id text NOT NULL REFERENCES locations(id), buyer_user_id text NOT NULL REFERENCES users(id), subtotal_cents integer NOT NULL CHECK(subtotal_cents>=0), discount_cents integer NOT NULL CHECK(discount_cents>=0), extra_fee_cents integer NOT NULL CHECK(extra_fee_cents>=0), total_cents integer NOT NULL CHECK(total_cents=subtotal_cents-discount_cents+extra_fee_cents AND total_cents>=0), stock_updated boolean NOT NULL, status text NOT NULL CHECK(status IN ('DRAFT','COMPLETED')), completed_at timestamptz);
CREATE TABLE IF NOT EXISTS purchase_items (id text PRIMARY KEY, purchase_id text NOT NULL REFERENCES purchases(id), item_id text NOT NULL REFERENCES items(id), location_id text NOT NULL REFERENCES locations(id), quantity numeric(14,3) NOT NULL CHECK(quantity>0), unit text NOT NULL CHECK(unit IN ('un','kg','g','L','ml','cx','pct')), unit_price_cents integer NOT NULL CHECK(unit_price_cents>=0), total_price_cents integer NOT NULL CHECK(total_price_cents>=0), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS audit_logs (id text PRIMARY KEY, user_id text REFERENCES users(id), user_name text NOT NULL, user_role text NOT NULL CHECK(user_role IN ('ADM_MASTER','ADM','OPERADOR','COMPRADOR')), action text NOT NULL CHECK(action IN ('CREATE','UPDATE','DELETE','REQUEST_PURCHASE','REPORT_STOCK_X','STOCK_DEDUCTION','COMPLETE_PURCHASE')), entity_type text NOT NULL, entity_id text NOT NULL, entity_name text NOT NULL, old_data jsonb, new_data jsonb, device_type text NOT NULL CHECK(device_type IN ('DESKTOP','MOBILE_WEB')), created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_user_role_check;
ALTER TABLE audit_logs ADD CONSTRAINT audit_logs_user_role_check CHECK(user_role IN ('ADM_MASTER','ADM','OPERADOR','COMPRADOR','NUTRICIONISTA'));
CREATE TABLE IF NOT EXISTS stock_movements (
  id text PRIMARY KEY,
  branch_id text REFERENCES branches(id),
  item_id text NOT NULL REFERENCES items(id),
  user_id text REFERENCES users(id),
  user_name text NOT NULL,
  user_role text NOT NULL CHECK(user_role IN ('ADM_MASTER','ADM','OPERADOR','COMPRADOR','NUTRICIONISTA')),
  operation_id text NOT NULL,
  movement_type text NOT NULL CHECK(movement_type IN ('INITIAL','MANUAL_ADJUSTMENT','MANUAL_DEDUCTION','SALE_DEDUCTION','PURCHASE_IN','STOCK_COUNT','IMPORT_IN')),
  quantity numeric(14,3) NOT NULL CHECK(quantity<>0),
  stock_before numeric(14,3) NOT NULL CHECK(stock_before>=0),
  stock_after numeric(14,3) NOT NULL CHECK(stock_after>=0),
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
  source_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK(stock_after=stock_before+quantity)
);
CREATE TABLE IF NOT EXISTS operations (user_id text REFERENCES users(id), id text NOT NULL, PRIMARY KEY(user_id,id));
CREATE TABLE IF NOT EXISTS security_events (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('LOGIN_SUCCESS','LOGIN_FAILURE','LOGIN_THROTTLED')),
  user_id text REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS security_events_date_idx ON security_events(created_at DESC);
CREATE INDEX IF NOT EXISTS sessions_expiration_idx ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
CREATE INDEX IF NOT EXISTS stock_movements_branch_date_idx ON stock_movements(branch_id,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS stock_movements_item_date_idx ON stock_movements(item_id,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS request_status_idx ON purchase_requests(status,created_at);
CREATE INDEX IF NOT EXISTS price_history_idx ON purchase_items(item_id,location_id,created_at DESC);
CREATE INDEX IF NOT EXISTS audit_date_idx ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS items_category_idx ON items(category,active);
DROP INDEX IF EXISTS auto_request_open_idx;
CREATE OR REPLACE FUNCTION reject_audit_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE'
     AND OLD.branch_id IS NULL
     AND NEW.branch_id IS NOT NULL
     AND app_current_user_role()='ADM_MASTER'
     AND current_setting('app.branch_id',true)='__unassigned__'
     AND current_setting('app.transfer_target',true)=NEW.branch_id
     AND (to_jsonb(NEW)-'branch_id')=(to_jsonb(OLD)-'branch_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Auditoria imutável';
END;
$$;
DROP TRIGGER IF EXISTS immutable_audit ON audit_logs;
DROP TRIGGER IF EXISTS immutable_audit_truncate ON audit_logs;
CREATE TRIGGER immutable_audit BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_audit_change();
CREATE TRIGGER immutable_audit_truncate BEFORE TRUNCATE ON audit_logs FOR EACH STATEMENT EXECUTE FUNCTION reject_audit_change();
CREATE TABLE IF NOT EXISTS operation_settings (singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), auto_min_requests boolean NOT NULL DEFAULT true, allow_manual_in_sales boolean NOT NULL DEFAULT true);
INSERT INTO operation_settings(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS registrations (
  id text PRIMARY KEY, name text NOT NULL, email text NOT NULL, password_hash text,
  status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','REJECTED')),
  created_at timestamptz NOT NULL DEFAULT now(), reviewed_at timestamptz,
  reviewed_by text REFERENCES users(id), approved_role text,
  CHECK ((status='PENDING') = (password_hash IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS registrations_pending_email_idx ON registrations(email) WHERE status='PENDING';


-- Multi-filial: preserva linhas sem filial (NULL); a inicialização só as atribui à Nordeschina quando não há outra matriz ativa.
CREATE OR REPLACE FUNCTION app_current_branch_id() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.branch_id', true), '')
$$;
CREATE OR REPLACE FUNCTION app_default_branch_id() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN current_setting('app.branch_id', true) IS NULL
      OR current_setting('app.branch_id', true) IN ('', '__unassigned__')
      THEN NULL
    ELSE current_setting('app.branch_id', true)
  END
$$;
CREATE OR REPLACE FUNCTION app_current_user_role() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT COALESCE(current_setting('app.user_role', true), '') $$;
CREATE OR REPLACE FUNCTION app_current_user_id() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.user_id', true), '') $$;
CREATE OR REPLACE FUNCTION app_branch_visible(row_branch_id text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN app_current_branch_id() = '__unassigned__'
      THEN row_branch_id IS NULL AND app_current_user_role() = 'ADM_MASTER'
    WHEN app_current_branch_id() IS NULL THEN false
    WHEN row_branch_id IS NULL THEN false
    WHEN row_branch_id <> app_current_branch_id() THEN false
    WHEN app_current_user_role() = 'ADM_MASTER' THEN true
    ELSE EXISTS (
      SELECT 1 FROM user_branches ub JOIN branches b ON b.id=ub.branch_id
      WHERE ub.user_id=app_current_user_id() AND ub.branch_id=row_branch_id AND b.active
    )
  END
$$;
CREATE OR REPLACE FUNCTION app_branch_writable(row_branch_id text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT app_current_branch_id() IS NOT NULL
    AND app_current_branch_id() <> '__unassigned__'
    AND row_branch_id = app_current_branch_id()
    AND EXISTS (SELECT 1 FROM branches WHERE id = app_current_branch_id() AND active)
    AND (
      app_current_user_role() = 'ADM_MASTER'
      OR EXISTS (SELECT 1 FROM user_branches ub WHERE ub.user_id=app_current_user_id() AND ub.branch_id=row_branch_id)
    )
$$;
CREATE OR REPLACE FUNCTION app_branch_transfer_allowed(row_branch_id text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT app_current_user_role() = 'ADM_MASTER'
    AND current_setting('app.transfer_target', true) IS NOT NULL
    AND row_branch_id = current_setting('app.transfer_target', true)
$$;
CREATE OR REPLACE FUNCTION app_seed_unassigned_allowed(row_branch_id text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT app_current_user_role() = 'ADM_MASTER'
    AND current_setting('app.seed_unassigned', true) = 'on'
    AND row_branch_id IS NULL
$$;
CREATE OR REPLACE FUNCTION app_master_audit_unassigned_allowed(row_branch_id text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT app_current_user_role() = 'ADM_MASTER'
    AND current_setting('app.allow_master_audit', true) = 'on'
    AND row_branch_id IS NULL
$$;
CREATE OR REPLACE FUNCTION app_master_audit_branch_allowed(row_branch_id text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT app_current_user_role() = 'ADM_MASTER'
    AND current_setting('app.allow_master_audit', true) = 'on'
    AND row_branch_id = app_current_branch_id()
    AND EXISTS (SELECT 1 FROM branches WHERE id=row_branch_id)
$$;
CREATE OR REPLACE FUNCTION reject_stock_movement_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE'
     AND OLD.branch_id IS NULL
     AND NEW.branch_id IS NOT NULL
     AND app_current_user_role()='ADM_MASTER'
     AND current_setting('app.branch_id',true)='__unassigned__'
     AND current_setting('app.transfer_target',true)=NEW.branch_id
     AND (to_jsonb(NEW)-'branch_id')=(to_jsonb(OLD)-'branch_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Movimentações de estoque são imutáveis';
END;
$$;
DROP TRIGGER IF EXISTS immutable_stock_movement ON stock_movements;
DROP TRIGGER IF EXISTS immutable_stock_movement_truncate ON stock_movements;
CREATE TRIGGER immutable_stock_movement BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION reject_stock_movement_mutation();
CREATE TRIGGER immutable_stock_movement_truncate BEFORE TRUNCATE ON stock_movements FOR EACH STATEMENT EXECUTE FUNCTION reject_stock_movement_mutation();

ALTER TABLE items ADD COLUMN IF NOT EXISTS branch_id text;
ALTER TABLE items ALTER COLUMN branch_id SET DEFAULT app_default_branch_id();
ALTER TABLE catalog_products ADD COLUMN IF NOT EXISTS branch_id text;
ALTER TABLE catalog_products ALTER COLUMN branch_id SET DEFAULT app_default_branch_id();
ALTER TABLE catalog_combo_options ADD COLUMN IF NOT EXISTS branch_id text;
ALTER TABLE catalog_combo_options ALTER COLUMN branch_id SET DEFAULT app_default_branch_id();
ALTER TABLE recipes ADD COLUMN IF NOT EXISTS branch_id text;
ALTER TABLE recipes ALTER COLUMN branch_id SET DEFAULT app_default_branch_id();
ALTER TABLE recipe_items ADD COLUMN IF NOT EXISTS branch_id text;
ALTER TABLE recipe_items ALTER COLUMN branch_id SET DEFAULT app_default_branch_id();
ALTER TABLE sales_deductions ADD COLUMN IF NOT EXISTS branch_id text;
ALTER TABLE sales_deductions ALTER COLUMN branch_id SET DEFAULT app_default_branch_id();
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS branch_id text;
ALTER TABLE purchase_requests ALTER COLUMN branch_id SET DEFAULT app_default_branch_id();
ALTER TABLE locations ADD COLUMN IF NOT EXISTS branch_id text;
ALTER TABLE locations ALTER COLUMN branch_id SET DEFAULT app_default_branch_id();
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS branch_id text;
ALTER TABLE purchases ALTER COLUMN branch_id SET DEFAULT app_default_branch_id();
ALTER TABLE purchase_items ADD COLUMN IF NOT EXISTS branch_id text;
ALTER TABLE purchase_items ALTER COLUMN branch_id SET DEFAULT app_default_branch_id();
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS branch_id text;
ALTER TABLE audit_logs ALTER COLUMN branch_id SET DEFAULT app_default_branch_id();
ALTER TABLE stock_movements ALTER COLUMN branch_id SET DEFAULT app_default_branch_id();
ALTER TABLE branch_settings ALTER COLUMN branch_id SET DEFAULT app_default_branch_id();

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='items'::regclass AND conname='items_branch_fk') THEN
    ALTER TABLE items ADD CONSTRAINT items_branch_fk FOREIGN KEY(branch_id) REFERENCES branches(id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='catalog_products'::regclass AND conname='catalog_products_branch_fk') THEN
    ALTER TABLE catalog_products ADD CONSTRAINT catalog_products_branch_fk FOREIGN KEY(branch_id) REFERENCES branches(id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='catalog_combo_options'::regclass AND conname='catalog_combo_options_branch_fk') THEN
    ALTER TABLE catalog_combo_options ADD CONSTRAINT catalog_combo_options_branch_fk FOREIGN KEY(branch_id) REFERENCES branches(id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='recipes'::regclass AND conname='recipes_branch_fk') THEN
    ALTER TABLE recipes ADD CONSTRAINT recipes_branch_fk FOREIGN KEY(branch_id) REFERENCES branches(id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='recipe_items'::regclass AND conname='recipe_items_branch_fk') THEN
    ALTER TABLE recipe_items ADD CONSTRAINT recipe_items_branch_fk FOREIGN KEY(branch_id) REFERENCES branches(id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='sales_deductions'::regclass AND conname='sales_deductions_branch_fk') THEN
    ALTER TABLE sales_deductions ADD CONSTRAINT sales_deductions_branch_fk FOREIGN KEY(branch_id) REFERENCES branches(id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='purchase_requests'::regclass AND conname='purchase_requests_branch_fk') THEN
    ALTER TABLE purchase_requests ADD CONSTRAINT purchase_requests_branch_fk FOREIGN KEY(branch_id) REFERENCES branches(id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='locations'::regclass AND conname='locations_branch_fk') THEN
    ALTER TABLE locations ADD CONSTRAINT locations_branch_fk FOREIGN KEY(branch_id) REFERENCES branches(id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='purchases'::regclass AND conname='purchases_branch_fk') THEN
    ALTER TABLE purchases ADD CONSTRAINT purchases_branch_fk FOREIGN KEY(branch_id) REFERENCES branches(id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='purchase_items'::regclass AND conname='purchase_items_branch_fk') THEN
    ALTER TABLE purchase_items ADD CONSTRAINT purchase_items_branch_fk FOREIGN KEY(branch_id) REFERENCES branches(id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='audit_logs'::regclass AND conname='audit_logs_branch_fk') THEN
    ALTER TABLE audit_logs ADD CONSTRAINT audit_logs_branch_fk FOREIGN KEY(branch_id) REFERENCES branches(id) NOT VALID;
  END IF;
END $$;

-- Les anciens códigos únicos passam a ser únicos dentro de cada filial.
ALTER TABLE catalog_products DROP CONSTRAINT IF EXISTS catalog_products_pdv_code_key;
ALTER TABLE recipes DROP CONSTRAINT IF EXISTS recipes_consumer_code_key;
ALTER TABLE sales_deductions DROP CONSTRAINT IF EXISTS sales_deductions_channel_external_id_key;
DROP INDEX IF EXISTS items_pdv_code_uq;
CREATE UNIQUE INDEX IF NOT EXISTS items_pdv_code_branch_uq ON items(branch_id,pdv_code) WHERE branch_id IS NOT NULL AND pdv_code IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS catalog_products_pdv_branch_uq ON catalog_products(branch_id,pdv_code) WHERE branch_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS recipes_consumer_branch_uq ON recipes(branch_id,consumer_code) WHERE branch_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS sales_deductions_external_branch_uq ON sales_deductions(branch_id,channel,external_id) WHERE branch_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS auto_request_open_branch_uq ON purchase_requests(branch_id,item_id) WHERE branch_id IS NOT NULL AND request_type='AUTO_MIN_STOCK' AND status IN ('PENDING','IN_CART');
CREATE UNIQUE INDEX IF NOT EXISTS items_id_branch_uq ON items(id,branch_id);
CREATE UNIQUE INDEX IF NOT EXISTS catalog_products_id_branch_uq ON catalog_products(id,branch_id);
CREATE UNIQUE INDEX IF NOT EXISTS recipes_id_branch_uq ON recipes(id,branch_id);
CREATE UNIQUE INDEX IF NOT EXISTS locations_id_branch_uq ON locations(id,branch_id);
CREATE UNIQUE INDEX IF NOT EXISTS purchases_id_branch_uq ON purchases(id,branch_id);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='recipe_items'::regclass AND conname='recipe_items_same_branch_recipe_fk') THEN
    ALTER TABLE recipe_items ADD CONSTRAINT recipe_items_same_branch_recipe_fk FOREIGN KEY(recipe_id,branch_id) REFERENCES recipes(id,branch_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='recipe_items'::regclass AND conname='recipe_items_same_branch_item_fk') THEN
    ALTER TABLE recipe_items ADD CONSTRAINT recipe_items_same_branch_item_fk FOREIGN KEY(item_id,branch_id) REFERENCES items(id,branch_id) DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='catalog_combo_options'::regclass AND conname='catalog_options_same_branch_combo_fk') THEN
    ALTER TABLE catalog_combo_options ADD CONSTRAINT catalog_options_same_branch_combo_fk FOREIGN KEY(combo_id,branch_id) REFERENCES catalog_products(id,branch_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='catalog_combo_options'::regclass AND conname='catalog_options_same_branch_product_fk') THEN
    ALTER TABLE catalog_combo_options ADD CONSTRAINT catalog_options_same_branch_product_fk FOREIGN KEY(product_id,branch_id) REFERENCES catalog_products(id,branch_id) DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='purchase_requests'::regclass AND conname='purchase_requests_same_branch_item_fk') THEN
    ALTER TABLE purchase_requests ADD CONSTRAINT purchase_requests_same_branch_item_fk FOREIGN KEY(item_id,branch_id) REFERENCES items(id,branch_id) DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='purchases'::regclass AND conname='purchases_same_branch_location_fk') THEN
    ALTER TABLE purchases ADD CONSTRAINT purchases_same_branch_location_fk FOREIGN KEY(location_id,branch_id) REFERENCES locations(id,branch_id) DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='purchase_items'::regclass AND conname='purchase_items_same_branch_purchase_fk') THEN
    ALTER TABLE purchase_items ADD CONSTRAINT purchase_items_same_branch_purchase_fk FOREIGN KEY(purchase_id,branch_id) REFERENCES purchases(id,branch_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='purchase_items'::regclass AND conname='purchase_items_same_branch_item_fk') THEN
    ALTER TABLE purchase_items ADD CONSTRAINT purchase_items_same_branch_item_fk FOREIGN KEY(item_id,branch_id) REFERENCES items(id,branch_id) DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='purchase_items'::regclass AND conname='purchase_items_same_branch_location_fk') THEN
    ALTER TABLE purchase_items ADD CONSTRAINT purchase_items_same_branch_location_fk FOREIGN KEY(location_id,branch_id) REFERENCES locations(id,branch_id) DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='stock_movements'::regclass AND conname='stock_movements_same_branch_item_fk') THEN
    ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_same_branch_item_fk FOREIGN KEY(item_id,branch_id) REFERENCES items(id,branch_id) DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION install_branch_rls(target_table text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target_table);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', target_table);
  EXECUTE format('DROP POLICY IF EXISTS branch_select_scope ON %I', target_table);
  EXECUTE format('DROP POLICY IF EXISTS branch_insert_scope ON %I', target_table);
  EXECUTE format('DROP POLICY IF EXISTS branch_update_scope ON %I', target_table);
  EXECUTE format('DROP POLICY IF EXISTS branch_delete_scope ON %I', target_table);
  EXECUTE format('CREATE POLICY branch_select_scope ON %I FOR SELECT USING (app_branch_visible(branch_id))', target_table);
  EXECUTE format('CREATE POLICY branch_insert_scope ON %I FOR INSERT WITH CHECK (app_branch_writable(branch_id) OR app_seed_unassigned_allowed(branch_id) OR app_master_audit_unassigned_allowed(branch_id) OR app_master_audit_branch_allowed(branch_id))', target_table);
  EXECUTE format('CREATE POLICY branch_update_scope ON %I FOR UPDATE USING (app_branch_visible(branch_id)) WITH CHECK (app_branch_writable(branch_id) OR app_seed_unassigned_allowed(branch_id) OR app_branch_transfer_allowed(branch_id))', target_table);
  EXECUTE format('CREATE POLICY branch_delete_scope ON %I FOR DELETE USING (app_branch_visible(branch_id) AND app_branch_writable(branch_id))', target_table);
END $$;
SELECT install_branch_rls('items');
SELECT install_branch_rls('stock_movements');
SELECT install_branch_rls('catalog_products');
SELECT install_branch_rls('catalog_combo_options');
SELECT install_branch_rls('recipes');
SELECT install_branch_rls('recipe_items');
SELECT install_branch_rls('sales_deductions');
SELECT install_branch_rls('purchase_requests');
SELECT install_branch_rls('locations');
SELECT install_branch_rls('purchases');
SELECT install_branch_rls('purchase_items');
SELECT install_branch_rls('audit_logs');
SELECT install_branch_rls('branch_settings');
SELECT install_branch_rls('branch_categories');
DROP FUNCTION install_branch_rls(text);
