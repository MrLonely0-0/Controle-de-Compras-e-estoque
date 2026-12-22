import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { initializeNordeschinaFromLegacy } from "../server/branch-migration.mjs";

const schema = await readFile(new URL("../server/schema.sql", import.meta.url), "utf8");
let load = null;
try {
  load = await readFile(new URL("../entregaveis/carga-app-revisao.sql", import.meta.url), "utf8");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const loadOptions = load ? {} : { skip: "Requer o artefato operacional ignorado entregaveis/carga-app-revisao.sql" };
async function prepareMatrix(db) {
  await db.query("INSERT INTO branches(id,name,kind) VALUES('branch-test','Matriz de teste','MATRIZ')");
  await db.query("SELECT set_config('app.user_role','ADM_MASTER',false),set_config('app.branch_id','branch-test',false)");
  await db.query("INSERT INTO branch_settings(branch_id) VALUES('branch-test')");
}

test("carga das fichas valida, é repetível e corrige Guaraná 64 para 108", loadOptions, async () => {
  const db = new PGlite();
  try {
    await db.exec(schema);
    await prepareMatrix(db);
    await db.query("INSERT INTO recipes(id,name,consumer_code) VALUES($1,$2,$3)", [
      "existing-guarana", "Refrigerante - Guaraná antártica 1L", "64",
    ]);

    await db.exec(load);
    const yakisoba = (await db.query(`
      SELECT r.consumer_code,r.additional_cost_cents,r.yield_quantity,r.sale_price_cents,
        count(ri.*)::int components,sum(ri.cost_cents)::int ingredient_cost,
        count(*) FILTER (WHERE ri.cost_cents IS NULL)::int unknown_costs
      FROM recipes r JOIN recipe_items ri ON ri.recipe_id=r.id
      WHERE r.id LIKE 'imp_r_%' AND r.name='Yakisoba Premium - P'
      GROUP BY r.id
    `)).rows[0];
    assert.deepEqual({
      code: yakisoba.consumer_code,
      additionalCost: yakisoba.additional_cost_cents,
      yield: Number(yakisoba.yield_quantity),
      salePrice: yakisoba.sale_price_cents,
      components: yakisoba.components,
      ingredientCost: yakisoba.ingredient_cost,
      unknownCosts: yakisoba.unknown_costs,
    }, { code: "33", additionalCost: 500, yield: 1, salePrice: 3990, components: 14, ingredientCost: 1228, unknownCosts: 1 });
    assert.equal((await db.query("SELECT consumer_code FROM recipes WHERE id='existing-guarana'")).rows[0].consumer_code, "108");

    await db.exec(load);
    const counts = (await db.query(`
      SELECT
        (SELECT count(*)::int FROM catalog_products WHERE id LIKE 'imp_p_%') products,
        (SELECT count(*)::int FROM items WHERE id LIKE 'imp_i_%') items,
        (SELECT count(*)::int FROM recipes WHERE id LIKE 'imp_r_%') recipes,
        (SELECT count(*)::int FROM recipe_items ri JOIN recipes r ON r.id=ri.recipe_id WHERE r.id LIKE 'imp_r_%') components,
        (SELECT count(*)::int FROM recipe_items ri JOIN recipes r ON r.id=ri.recipe_id WHERE r.id LIKE 'imp_r_%' AND ri.cost_cents IS NOT NULL) costed_components,
        (SELECT count(*)::int FROM recipe_items ri JOIN recipes r ON r.id=ri.recipe_id WHERE r.id LIKE 'imp_r_%' AND ri.cost_cents IS NULL) unknown_cost_components
    `)).rows[0];
    assert.deepEqual(counts, { products: 113, items: 55, recipes: 72, components: 451, costed_components: 414, unknown_cost_components: 37 });
  } finally {
    await db.close();
  }
});

test("carga interrompe e reverte se o código 108 já estiver ocupado", loadOptions, async () => {
  const db = new PGlite();
  try {
    await db.exec(schema);
    await prepareMatrix(db);
    await db.query("INSERT INTO recipes(id,name,consumer_code) VALUES($1,$2,$3),($4,$5,$6)", [
      "existing-guarana", "Refrigerante - Guaraná antártica 1L", "64",
      "occupied-108", "Parmegiana cadastrada", "108",
    ]);
    await assert.rejects(db.exec(load), error =>
      error.code === "P0001" && error.message.includes("108"),
    );
    await db.exec("ROLLBACK");
    assert.equal((await db.query("SELECT count(*)::int n FROM recipes WHERE id LIKE 'imp_r_%'")).rows[0].n, 0);
  } finally {
    await db.close();
  }
});

test("bootstrap mantém fichas antigas visíveis na matriz Nordeschina e recompõe o saldo inicial sem duplicar histórico", async () => {
  const db = new PGlite();
  try {
    await db.exec(schema);
    await db.query("INSERT INTO users(id,name,email,password_hash,role) VALUES('legacy-user','Usuária legada','legacy@example.com','hash','OPERADOR')");
    await db.query(`SELECT
      set_config('app.user_role','ADM_MASTER',false),
      set_config('app.user_id','master',false),
      set_config('app.branch_id','__unassigned__',false),
      set_config('app.seed_unassigned','on',false),
      set_config('app.allow_master_audit','on',false)`);
    await db.query(`INSERT INTO items(id,name,category,unit,current_stock,min_stock,ideal_stock,deduction_mode)
      VALUES('legacy-item','Insumo sem filial','Mercearia','kg',5.125,1,10,'AUTO'),
            ('legacy-item-with-history','Insumo com histórico','Proteínas','kg',2,0,5,'MANUAL')`);
    await db.query("INSERT INTO recipes(id,name,consumer_code) VALUES('legacy-recipe','Ficha antiga visível','LEGACY-RECIPE')");
    await db.query("INSERT INTO recipe_items(recipe_id,item_id,quantity,cost_cents) VALUES('legacy-recipe','legacy-item',0.25,125)");
    await db.query(`INSERT INTO stock_movements
      (id,item_id,user_id,user_name,user_role,operation_id,movement_type,quantity,stock_before,stock_after,reason)
      VALUES('legacy-existing-movement','legacy-item-with-history','legacy-user','Usuária legada','OPERADOR',
        'legacy-existing-operation','INITIAL',2,0,2,'Histórico existente')`);
    await db.query(`INSERT INTO audit_logs
      (id,user_name,user_role,action,entity_type,entity_id,entity_name,device_type)
      VALUES('legacy-item-audit','ADM Master','ADM_MASTER','CREATE','items','legacy-item','Insumo sem filial','DESKTOP'),
            ('global-user-audit','ADM Master','ADM_MASTER','CREATE','users','legacy-user','Usuária legada','DESKTOP')`);

    let migration;
    await db.transaction(async client => {
      migration = await initializeNordeschinaFromLegacy(client);
    });
    assert.equal(migration.created, true);
    assert.equal(migration.branch.name, "Nordeschina");
    assert.equal(migration.branch.kind, "MATRIZ");
    assert.equal(migration.migrated.opening_stock_movements, 1);

    await db.query(`SELECT
      set_config('app.user_role','ADM_MASTER',false),
      set_config('app.user_id','master',false),
      set_config('app.branch_id','branch-nordeschina',false),
      set_config('app.seed_unassigned','off',false),
      set_config('app.transfer_target','',false),
      set_config('app.allow_master_audit','off',false)`);
    const recipe = (await db.query(`SELECT r.*,ri.branch_id item_branch_id,ri.item_id,ri.cost_cents
      FROM recipes r JOIN recipe_items ri ON ri.recipe_id=r.id
      WHERE app_branch_visible(r.branch_id) AND app_branch_visible(ri.branch_id)
        AND r.consumer_code='LEGACY-RECIPE'`)).rows[0];
    assert.equal(recipe.branch_id, "branch-nordeschina");
    assert.equal(recipe.item_branch_id, "branch-nordeschina");
    assert.equal(recipe.cost_cents, 125);
    const items = (await db.query("SELECT id,current_stock,branch_id FROM items ORDER BY id")).rows;
    assert.equal(items.find(item => item.id === "legacy-item").branch_id, "branch-nordeschina");
    assert.equal(Number(items.find(item => item.id === "legacy-item").current_stock), 5.125);
    const movements = (await db.query("SELECT * FROM stock_movements ORDER BY id")).rows;
    assert.equal(movements.length, 2, "não recria abertura para um item que já tem histórico");
    const opening = movements.find(movement => movement.item_id === "legacy-item");
    assert.equal(opening.movement_type, "INITIAL");
    assert.equal(Number(opening.quantity), 5.125);
    assert.equal(Number(opening.stock_before), 0);
    assert.equal(Number(opening.stock_after), 5.125);
    assert.match(opening.reason, /histórico anterior.*não disponível/i);
    assert.equal((await db.query("SELECT branch_id FROM audit_logs WHERE id='legacy-item-audit'")).rows[0].branch_id, "branch-nordeschina");
    assert.equal((await db.query("SELECT branch_id FROM audit_logs WHERE id='global-user-audit'")).rows[0].branch_id, null);
    assert.deepEqual((await db.query("SELECT branch_id FROM user_branches WHERE user_id='legacy-user'")).rows.map(row => row.branch_id), ["branch-nordeschina"]);
    assert.equal((await db.query("SELECT count(*)::int count FROM branches WHERE kind='MATRIZ' AND active")).rows[0].count, 1);

    let repeat;
    await db.transaction(async client => {
      repeat = await initializeNordeschinaFromLegacy(client);
    });
    assert.equal(repeat, null, "reiniciar a migração não duplica dados nem livros de abertura");
    assert.equal((await db.query("SELECT count(*)::int count FROM stock_movements WHERE item_id='legacy-item'")).rows[0].count, 1);
  } finally {
    await db.close();
  }
});

test("cria Nordeschina como matriz sem transferir legado para uma filial já existente", async () => {
  const db = new PGlite();
  try {
    await db.exec(schema);
    await db.query("INSERT INTO branches(id,name,kind) VALUES('existing-filial','Unidade adicional','FILIAL')");
    await db.query(`SELECT
      set_config('app.user_role','ADM_MASTER',false),
      set_config('app.user_id','master',false),
      set_config('app.branch_id','__unassigned__',false),
      set_config('app.seed_unassigned','on',false),
      set_config('app.allow_master_audit','on',false)`);
    await db.query("INSERT INTO items(id,name,category,unit,current_stock,min_stock,ideal_stock,deduction_mode) VALUES('legacy-primary-item','Saldo legado','Mercearia','kg',3,0,5,'AUTO')");
    await db.query("INSERT INTO recipes(id,name,consumer_code) VALUES('legacy-primary-recipe','Ficha matriz','LEGACY-MATRIX')");
    await db.query("INSERT INTO recipe_items(recipe_id,item_id,quantity) VALUES('legacy-primary-recipe','legacy-primary-item',1)");

    let result;
    await db.transaction(async client => {
      result = await initializeNordeschinaFromLegacy(client);
    });
    assert.equal(result.created, true);
    assert.equal(result.branch.name, "Nordeschina");
    assert.equal((await db.query("SELECT count(*)::int count FROM branches WHERE active AND kind='MATRIZ'")).rows[0].count, 1);
    assert.equal((await db.query("SELECT kind FROM branches WHERE id='existing-filial'")).rows[0].kind, "FILIAL");
    assert.equal((await db.query("SELECT branch_id FROM recipes WHERE id='legacy-primary-recipe'")).rows[0].branch_id, "branch-nordeschina");
    assert.equal((await db.query("SELECT branch_id FROM items WHERE id='legacy-primary-item'")).rows[0].branch_id, "branch-nordeschina");
    assert.equal((await db.query("SELECT count(*)::int count FROM stock_movements WHERE item_id='legacy-primary-item'")).rows[0].count, 1);
  } finally {
    await db.close();
  }
});

test("escopo RLS exige associação usuário-filial também para consultas SQL diretas", async () => {
  const db = new PGlite();
  try {
    await db.exec(schema);
    await db.query("INSERT INTO branches(id,name,kind) VALUES('branch-a','Filial A','MATRIZ'),('branch-b','Filial B','FILIAL')");
    await db.query("INSERT INTO users(id,name,email,password_hash,role) VALUES('reader','Leitora','reader@example.com','hash','OPERADOR')");
    await db.query("INSERT INTO user_branches(user_id,branch_id) VALUES('reader','branch-a')");
    await db.query("SELECT set_config('app.user_role','ADM_MASTER',false),set_config('app.user_id','master',false),set_config('app.branch_id','branch-a',false)");
    await db.query("INSERT INTO items(id,name,category,unit,current_stock,min_stock,ideal_stock,deduction_mode) VALUES('only-a','Somente A','Mercearia','kg',1,0,2,'MANUAL')");
    await db.query(`INSERT INTO stock_movements(id,item_id,user_id,user_name,user_role,operation_id,movement_type,quantity,stock_before,stock_after,reason)
      VALUES('move-a','only-a','reader','Leitora','OPERADOR','op-a','INITIAL',1,0,1,'Saldo inicial de teste')`);
    await db.query("SELECT set_config('app.branch_id','__unassigned__',false),set_config('app.seed_unassigned','on',false)");
    await db.query("INSERT INTO items(id,name,category,unit,current_stock,min_stock,ideal_stock,deduction_mode) VALUES('legacy-unassigned','Sem filial','Mercearia','kg',1,0,2,'MANUAL')");
    await db.query("SELECT set_config('app.branch_id','branch-b',false),set_config('app.seed_unassigned','off',false)");
    await db.query("INSERT INTO items(id,name,category,unit,current_stock,min_stock,ideal_stock,deduction_mode) VALUES('only-b','Somente B','Mercearia','kg',1,0,2,'MANUAL')");
    await db.exec("CREATE ROLE branch_master NOLOGIN NOSUPERUSER NOBYPASSRLS; GRANT USAGE ON SCHEMA public TO branch_master; GRANT SELECT ON items,branches,user_branches TO branch_master;");
    await db.query("SET ROLE branch_master");
    await db.query("SELECT set_config('app.user_role','ADM_MASTER',false),set_config('app.branch_id','branch-a',false)");
    assert.deepEqual((await db.query("SELECT id FROM items ORDER BY id")).rows.map(row => row.id), ["only-a"], "Master não deve misturar dados de outras filiais ou registros sem filial na unidade ativa");
    await db.query("SELECT set_config('app.branch_id','__unassigned__',false)");
    assert.deepEqual((await db.query("SELECT id FROM items ORDER BY id")).rows.map(row => row.id), ["legacy-unassigned"]);
    await db.query("RESET ROLE");
    await db.exec("CREATE ROLE branch_reader NOLOGIN NOSUPERUSER NOBYPASSRLS; GRANT USAGE ON SCHEMA public TO branch_reader; GRANT SELECT,INSERT ON items TO branch_reader; GRANT SELECT ON stock_movements,branches,user_branches TO branch_reader;");
    await db.query("SET ROLE branch_reader");
    await db.query("SELECT set_config('app.user_role','OPERADOR',false),set_config('app.user_id','reader',false),set_config('app.branch_id','branch-a',false)");
    assert.deepEqual((await db.query("SELECT id FROM items ORDER BY id")).rows.map(row => row.id), ["only-a"]);
    assert.deepEqual((await db.query("SELECT id FROM stock_movements ORDER BY id")).rows.map(row => row.id), ["move-a"]);
    await db.query("SELECT set_config('app.branch_id','branch-b',false)");
    assert.deepEqual((await db.query("SELECT id FROM items ORDER BY id")).rows, []);
    assert.deepEqual((await db.query("SELECT id FROM stock_movements ORDER BY id")).rows, []);
    await assert.rejects(db.query("INSERT INTO items(id,name,category,unit,current_stock,min_stock,ideal_stock,deduction_mode) VALUES('forbidden','Não autorizado','Mercearia','kg',1,0,2,'MANUAL')"), /row-level security|policy/i);
    await db.query("RESET ROLE");
    await db.query("SELECT set_config('app.user_role','ADM_MASTER',false),set_config('app.branch_id','branch-a',false)");
    await assert.rejects(db.query("UPDATE stock_movements SET reason='tentativa de adulteração' WHERE id='move-a'"), /Movimentações de estoque são imutáveis/);
    await assert.rejects(db.query("DELETE FROM stock_movements WHERE id='move-a'"), /Movimentações de estoque são imutáveis/);
    await assert.rejects(db.query("TRUNCATE stock_movements"), /Movimentações de estoque são imutáveis/);
    await db.exec("CREATE ROLE master_bootstrap NOLOGIN NOSUPERUSER NOBYPASSRLS; GRANT INSERT ON audit_logs TO master_bootstrap; GRANT SELECT ON branches,user_branches TO master_bootstrap;");
    await db.query("SET ROLE master_bootstrap");
    await db.query("SELECT set_config('app.user_role','ADM_MASTER',false),set_config('app.user_id','master',false),set_config('app.branch_id','__unassigned__',false),set_config('app.allow_master_audit','on',false)");
    await db.query("INSERT INTO audit_logs(id,user_name,user_role,action,entity_type,entity_id,entity_name,device_type) VALUES('bootstrap-audit','ADM Master','ADM_MASTER','CREATE','users','master','ADM Master','DESKTOP')");
    await db.query("RESET ROLE");
    assert.equal((await db.query("SELECT branch_id FROM audit_logs WHERE id='bootstrap-audit'")).rows[0].branch_id,null);
  } finally {
    await db.close();
  }
});

test("migração move linhas antigas em transação, preserva vínculos e mantém auditoria imutável", async () => {
  const db = new PGlite();
  try {
    await db.exec(schema);
    await db.query("INSERT INTO branches(id,name,kind) VALUES('legacy-dest','Matriz inicial','MATRIZ')");
    await db.query("SELECT set_config('app.user_role','ADM_MASTER',false),set_config('app.user_id','master',false),set_config('app.branch_id','legacy-dest',false)");
    await db.query("INSERT INTO branch_settings(branch_id) VALUES('legacy-dest')");
    await db.query("SELECT set_config('app.branch_id','__unassigned__',false),set_config('app.seed_unassigned','on',false),set_config('app.allow_master_audit','on',false)");
    await db.query("INSERT INTO items(id,name,category,unit,current_stock,min_stock,ideal_stock,deduction_mode) VALUES('legacy-item','Insumo legado','Mercearia','kg',5,0,10,'MANUAL')");
    await db.query(`INSERT INTO stock_movements(id,item_id,user_name,user_role,operation_id,movement_type,quantity,stock_before,stock_after,reason)
      VALUES('legacy-movement','legacy-item','ADM Master','ADM_MASTER','legacy-op','INITIAL',5,0,5,'Saldo inicial legado')`);
    await db.query("INSERT INTO recipes(id,name,consumer_code) VALUES('legacy-recipe','Ficha legada','OLD-1')");
    await db.query("INSERT INTO recipe_items(recipe_id,item_id,quantity,cost_cents) VALUES('legacy-recipe','legacy-item',1,200)");
    await db.query("INSERT INTO audit_logs(id,user_name,user_role,action,entity_type,entity_id,entity_name,device_type) VALUES('legacy-audit','ADM Master','ADM_MASTER','CREATE','items','legacy-item','Insumo legado','DESKTOP'),('global-audit','ADM Master','ADM_MASTER','CREATE','users','legacy-user','Conta antiga','DESKTOP')");

    await db.transaction(async client => {
      await client.query("SELECT set_config('app.user_role','ADM_MASTER',true),set_config('app.user_id','master',true),set_config('app.branch_id','__unassigned__',true),set_config('app.seed_unassigned','off',true),set_config('app.transfer_target','legacy-dest',true)");
      await client.query("SET CONSTRAINTS ALL DEFERRED");
      for (const table of ["items","stock_movements","recipes","recipe_items"])
        await client.query(`UPDATE ${table} SET branch_id='legacy-dest' WHERE branch_id IS NULL`);
      await client.query("UPDATE audit_logs SET branch_id='legacy-dest' WHERE branch_id IS NULL AND entity_type NOT IN ('users','registrations','branches','branch_settings')");
    });
    assert.equal((await db.query("SELECT branch_id FROM items WHERE id='legacy-item'")).rows[0].branch_id, "legacy-dest");
    assert.equal((await db.query("SELECT branch_id FROM stock_movements WHERE id='legacy-movement'")).rows[0].branch_id, "legacy-dest");
    assert.equal((await db.query("SELECT branch_id FROM recipes WHERE id='legacy-recipe'")).rows[0].branch_id, "legacy-dest");
    assert.equal((await db.query("SELECT branch_id FROM recipe_items WHERE recipe_id='legacy-recipe'")).rows[0].branch_id, "legacy-dest");
    assert.equal((await db.query("SELECT branch_id FROM audit_logs WHERE id='legacy-audit'")).rows[0].branch_id, "legacy-dest");
    assert.equal((await db.query("SELECT branch_id FROM audit_logs WHERE id='global-audit'")).rows[0].branch_id, null);
    await assert.rejects(db.query("UPDATE audit_logs SET entity_name='tentativa' WHERE id='legacy-audit'"), /Auditoria imutável/);
  } finally {
    await db.close();
  }
});

test("migração de legado reverte todas as tabelas se um conflito impedir a atribuição", async () => {
  const db = new PGlite();
  try {
    await db.exec(schema);
    await db.query("INSERT INTO branches(id,name,kind) VALUES('rollback-dest','Matriz de rollback','MATRIZ')");
    await db.query("SELECT set_config('app.user_role','ADM_MASTER',false),set_config('app.user_id','master',false),set_config('app.branch_id','rollback-dest',false)");
    await db.query("INSERT INTO branch_settings(branch_id) VALUES('rollback-dest')");
    await db.query("INSERT INTO catalog_products(id,name,pdv_code,kind) VALUES('branch-product','Produto existente','DUPLICADO','PRODUCT')");
    await db.query("SELECT set_config('app.branch_id','__unassigned__',false),set_config('app.seed_unassigned','on',false)");
    await db.query("INSERT INTO items(id,name,category,unit,current_stock,min_stock,ideal_stock,deduction_mode) VALUES('legacy-before-conflict','Item legado','Mercearia','kg',1,0,1,'MANUAL')");
    await db.query(`INSERT INTO stock_movements(id,item_id,user_name,user_role,operation_id,movement_type,quantity,stock_before,stock_after,reason)
      VALUES('rollback-movement','legacy-before-conflict','ADM Master','ADM_MASTER','rollback-op','INITIAL',1,0,1,'Saldo inicial legado')`);
    await db.query("INSERT INTO catalog_products(id,name,pdv_code,kind) VALUES('legacy-product','Produto legado','DUPLICADO','PRODUCT')");

    await assert.rejects(db.transaction(async client => {
      await client.query("SELECT set_config('app.user_role','ADM_MASTER',true),set_config('app.user_id','master',true),set_config('app.branch_id','__unassigned__',true),set_config('app.seed_unassigned','off',true),set_config('app.transfer_target','rollback-dest',true)");
      await client.query("SET CONSTRAINTS ALL DEFERRED");
      for (const table of ["items","stock_movements","catalog_products","recipes","locations","purchases","sales_deductions","purchase_requests","catalog_combo_options","purchase_items","recipe_items"])
        await client.query(`UPDATE ${table} SET branch_id='rollback-dest' WHERE branch_id IS NULL`);
      await client.query("UPDATE audit_logs SET branch_id='rollback-dest' WHERE branch_id IS NULL AND entity_type NOT IN ('users','registrations','branches','branch_settings')");
    }), error => error.code === "23505");
    assert.equal((await db.query("SELECT branch_id FROM items WHERE id='legacy-before-conflict'")).rows[0].branch_id, null);
    assert.equal((await db.query("SELECT branch_id FROM stock_movements WHERE id='rollback-movement'")).rows[0].branch_id, null);
    assert.equal((await db.query("SELECT branch_id FROM catalog_products WHERE id='legacy-product'")).rows[0].branch_id, null);
  } finally {
    await db.close();
  }
});
