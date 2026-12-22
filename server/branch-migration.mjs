import { randomUUID } from "node:crypto";

export const legacyRelations = [
  "items",
  "stock_movements",
  "catalog_products",
  "recipes",
  "locations",
  "purchases",
  "sales_deductions",
  "purchase_requests",
  "catalog_combo_options",
  "purchase_items",
  "recipe_items",
];

const globalAuditTypes = ["users", "registrations", "branches", "branch_settings"];
const defaultCategories = [
  "Embalagens", "Proteínas", "Hortifrúti", "Mercearia",
  "Bebidas", "Molhos", "Limpeza", "Descartáveis",
];

export async function countLegacyRows(client) {
  const counts = legacyRelations.map(
    table => `(SELECT count(*) FROM ${table} WHERE branch_id IS NULL)`,
  );
  counts.push(`(SELECT count(*) FROM audit_logs WHERE branch_id IS NULL AND entity_type <> ALL($1::text[]))`);
  const result = await client.query(`SELECT (${counts.join("+")})::bigint AS count`, [globalAuditTypes]);
  return Number(result.rows[0].count);
}

export async function backfillOpeningStockLedger(client, setContext, branchIds) {
  const branches = branchIds
    ? (await client.query(
        "SELECT id FROM branches WHERE active AND id=ANY($1::text[]) ORDER BY id",
        [branchIds],
      )).rows
    : (await client.query("SELECT id FROM branches WHERE active ORDER BY id")).rows;
  let inserted = 0;

  for (const branch of branches) {
    await setContext(branch.id);
    const result = await client.query(
      `INSERT INTO stock_movements
        (id,branch_id,item_id,user_id,user_name,user_role,operation_id,movement_type,
         quantity,stock_before,stock_after,reason,source_id)
       SELECT md5('opening-stock:'||i.id),$1,i.id,NULL,'Sistema (migração)',
         'ADM_MASTER',md5('opening-operation:'||i.id),'INITIAL',i.current_stock,0,
         i.current_stock,'Saldo inicial migrado; histórico anterior ao livro de movimentos não disponível.',
         'schema-migration'
       FROM items i
       WHERE i.branch_id=$1 AND i.current_stock>0
         AND NOT EXISTS (SELECT 1 FROM stock_movements m WHERE m.item_id=i.id)
       ON CONFLICT(id) DO NOTHING`,
      [branch.id],
    );
    inserted += result.rowCount;
  }
  return inserted;
}

export async function assignLegacyRowsToBranch(
  client,
  branch,
  setContext,
  { assignExistingUsers = false } = {},
) {
  await setContext("__unassigned__", { transferTarget: branch.id });
  await client.query("SET CONSTRAINTS ALL DEFERRED");
  const moved = {};

  for (const table of legacyRelations) {
    const result = await client.query(
      `UPDATE ${table} SET branch_id=$1 WHERE branch_id IS NULL`,
      [branch.id],
    );
    moved[table] = result.rowCount;
  }

  const auditResult = await client.query(
    `UPDATE audit_logs SET branch_id=$1
      WHERE branch_id IS NULL AND entity_type <> ALL($2::text[])`,
    [branch.id, globalAuditTypes],
  );
  moved.audit_logs = auditResult.rowCount;

  if (assignExistingUsers) {
    const memberships = await client.query(
      `INSERT INTO user_branches(user_id,branch_id)
       SELECT id,$1 FROM users
       WHERE active AND deleted_at IS NULL AND role <> 'ADM_MASTER'
       ON CONFLICT DO NOTHING`,
      [branch.id],
    );
    moved.user_branches = memberships.rowCount;
  }

  await setContext(branch.id);
  await client.query(
    `INSERT INTO branch_settings(branch_id,auto_min_requests,allow_manual_in_sales)
     SELECT $1,auto_min_requests,allow_manual_in_sales FROM operation_settings
     ON CONFLICT(branch_id) DO NOTHING`,
    [branch.id],
  );
  await client.query(
    `INSERT INTO branch_categories(branch_id,name,active)
     SELECT $1,cc.name,true FROM category_catalog cc
     WHERE cc.name <> ALL($2::text[])
       AND EXISTS (SELECT 1 FROM items i WHERE i.branch_id=$1 AND i.category=cc.name)
     ON CONFLICT(branch_id,name) DO UPDATE SET active=true`,
    [branch.id, defaultCategories],
  );
  moved.opening_stock_movements = await backfillOpeningStockLedger(
    client,
    setContext,
    [branch.id],
  );
  await setContext(branch.id);
  return moved;
}

async function setMigrationContext(client, branchId, extra = {}) {
  await client.query(
    `SELECT set_config('app.user_role','ADM_MASTER',true),
            set_config('app.user_id','__schema_migration__',true),
            set_config('app.branch_id',$1,true),
            set_config('app.seed_unassigned',$2,true),
            set_config('app.transfer_target',$3,true),
            set_config('app.allow_master_audit',$4,true)`,
    [branchId, extra.seed ? "on" : "off", extra.transferTarget || "", extra.allowMasterAudit ? "on" : "off"],
  );
}

export async function initializeNordeschinaFromLegacy(client) {
  await setMigrationContext(client, "__unassigned__", { seed: true, allowMasterAudit: true });
  const legacyCount = await countLegacyRows(client);
  const found = (await client.query(
    `SELECT * FROM branches
     WHERE lower(name)=lower('Nordeschina') AND kind='MATRIZ' AND active
     ORDER BY created_at,id LIMIT 1`,
  )).rows[0];
  let branch = found;
  let created = false;

  if (!branch) {
    const nameAlreadyUsed = (await client.query(
      "SELECT 1 FROM branches WHERE lower(name)=lower('Nordeschina') LIMIT 1",
    )).rows.length > 0;
    const activeMatrixExists = (await client.query(
      "SELECT 1 FROM branches WHERE kind='MATRIZ' AND active LIMIT 1",
    )).rows.length > 0;
    if (nameAlreadyUsed || activeMatrixExists || !legacyCount) return null;

    branch = (await client.query(
      `INSERT INTO branches(id,name,kind,address,logo_url,brand_color)
       VALUES('branch-nordeschina','Nordeschina','MATRIZ','','','#b94719')
       RETURNING *`,
    )).rows[0];
    created = true;
  }
  if (!legacyCount) return null;

  const moved = await assignLegacyRowsToBranch(
    client,
    branch,
    (branchId, extra) => setMigrationContext(client, branchId, extra),
    { assignExistingUsers: created },
  );
  await client.query(
    `INSERT INTO audit_logs
      (id,user_name,user_role,action,entity_type,entity_id,entity_name,new_data,device_type)
     VALUES($1,'Migração do sistema','ADM_MASTER','CREATE','branches',$2,$3,$4,'DESKTOP')`,
    [
      randomUUID(),
      branch.id,
      created
        ? "Matriz Nordeschina criada; dados antigos preservados"
        : "Dados operacionais antigos atribuídos à matriz Nordeschina",
      JSON.stringify({ ...branch, migrated: moved, legacyCount }),
    ],
  );
  return { branch, created, migrated: moved, legacyCount };
}
