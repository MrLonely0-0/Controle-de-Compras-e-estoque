import { db, tx, migrate, hash } from "./db.mjs";
import { assignLegacyRowsToBranch, initializeNordeschinaFromLegacy } from "./branch-migration.mjs";
export const catalog = [
  ["Filé de frango", "Proteínas", "kg", 3.5, 8, 20, "AUTO", 1690],
  ["Embalagem box 500 ml", "Embalagens", "un", 18, 50, 150, "AUTO", 89],
  ["Molho shoyu", "Molhos", "L", 2, 5, 12, "MANUAL", 1190],
  ["Macarrão yakisoba", "Mercearia", "kg", 14, 8, 25, "AUTO", 790],
  ["Refrigerante cola 350 ml", "Bebidas", "un", 48, 24, 72, "AUTO", 279],
  ["Sacola kraft delivery", "Descartáveis", "un", 85, 40, 200, "MANUAL", 45],
  ["Alcatra bovina", "Proteínas", "kg", 0, 5, 15, "AUTO", 3590],
  ["Brócolis", "Hortifrúti", "kg", 4, 2, 8, "AUTO", 790],
  ["Cenoura", "Hortifrúti", "kg", 6, 3, 12, "AUTO", 399],
  ["Repolho", "Hortifrúti", "kg", 5, 3, 10, "AUTO", 299],
  ["Óleo de soja", "Mercearia", "L", 4, 6, 18, "MANUAL", 659],
  ["Arroz branco", "Mercearia", "kg", 22, 10, 30, "AUTO", 529],
  ["Marmitex alumínio", "Embalagens", "un", 120, 40, 200, "AUTO", 75],
  ["Guardanapo", "Descartáveis", "pct", 16, 5, 20, "MANUAL", 329],
  ["Detergente neutro", "Limpeza", "L", 8, 3, 12, "MANUAL", 549],
  ["Água sanitária", "Limpeza", "L", 7, 3, 12, "MANUAL", 419],
  ["Molho agridoce", "Molhos", "L", 6, 2, 10, "AUTO", 1390],
  ["Água mineral 500 ml", "Bebidas", "un", 36, 15, 60, "AUTO", 115],
  ["Cebola roxa", "Hortifrúti", "kg", 7, 3, 12, "AUTO", 599],
  ["Farinha de trigo", "Mercearia", "kg", 10, 4, 18, "MANUAL", 499],
];
export async function seed(password) {
  try {
    await tx(client => initializeNordeschinaFromLegacy(client));
  } catch (error) {
    if (!String(error.code || "").startsWith("23")) throw error;
    console.error("Migração do legado pelo seed não concluída; nenhum dado foi alterado:", error.message);
    return;
  }

  await tx(async (c) => {
    const q = (s, p = []) => c.query(s, p);
    const setContext = async (branchId, extra = {}) => q(
      `SELECT set_config('app.user_role','ADM_MASTER',true),
              set_config('app.user_id','__seed__',true),
              set_config('app.branch_id',$1,true),
              set_config('app.seed_unassigned',$2,true),
              set_config('app.transfer_target',$3,true),
              set_config('app.allow_master_audit',$4,true)`,
      [branchId, extra.seed ? "on" : "off", extra.transferTarget || "", extra.allowMasterAudit ? "on" : "off"],
    );
    await setContext("__unassigned__", { seed: true, allowMasterAudit: true });

    const existingUsers = (await q("SELECT id,role FROM users")).rows;
    let existingBranches = (await q("SELECT id,name,kind,active FROM branches ORDER BY created_at,id")).rows;
    if (existingUsers.length) {
      if (!existingBranches.length) {
        const branch = (await q(
          "INSERT INTO branches(id,name,kind) VALUES('branch-nordeschina','Nordeschina','MATRIZ') RETURNING *",
        )).rows[0];
        await setContext(branch.id);
        await q("INSERT INTO branch_settings(branch_id) VALUES($1) ON CONFLICT DO NOTHING",[branch.id]);
        await assignLegacyRowsToBranch(c, branch, setContext, { assignExistingUsers: true });
      }
      return;
    }
    if (existingBranches.length) return;

    const unassigned = Number((await q(`SELECT
      (SELECT count(*) FROM items WHERE branch_id IS NULL) +
      (SELECT count(*) FROM stock_movements WHERE branch_id IS NULL) +
      (SELECT count(*) FROM catalog_products WHERE branch_id IS NULL) +
      (SELECT count(*) FROM recipes WHERE branch_id IS NULL) +
      (SELECT count(*) FROM recipe_items WHERE branch_id IS NULL) +
      (SELECT count(*) FROM locations WHERE branch_id IS NULL) +
      (SELECT count(*) FROM purchases WHERE branch_id IS NULL) +
      (SELECT count(*) FROM sales_deductions WHERE branch_id IS NULL) +
      (SELECT count(*) FROM purchase_requests WHERE branch_id IS NULL) +
      (SELECT count(*) FROM catalog_combo_options WHERE branch_id IS NULL) +
      (SELECT count(*) FROM purchase_items WHERE branch_id IS NULL) AS count`)).rows[0].count);
    if (unassigned) return;

    const roles = [
      ["master", "Camila Andrade", "ADM_MASTER"],
      ["admin", "Mariana Costa", "ADM"],
      ["operador", "Rafael Lima", "OPERADOR"],
      ["comprador", "João Santos", "COMPRADOR"],
    ];
    for (const [id, name, role] of roles)
      await q(
        "INSERT INTO users(id,name,email,password_hash,role) VALUES($1,$2,$3,$4,$5)",
        [id, name, `${id}@nordeschina.demo`, hash(password), role],
      );
    const branchId = "branch-nordeschina";
    await q("INSERT INTO branches(id,name,kind) VALUES($1,'Nordeschina','MATRIZ')",[branchId]);
    await setContext(branchId);
    await q("INSERT INTO branch_settings(branch_id) VALUES($1) ON CONFLICT DO NOTHING",[branchId]);
    for (const [userId, , role] of roles) if (role !== "ADM_MASTER")
      await q("INSERT INTO user_branches(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[userId,branchId]);
    const places = [
      ["Atacadão", "Atacarejo", "Imbiribeira, Recife"],
      ["Assaí Atacadista", "Atacarejo", "Boa Viagem, Recife"],
      ["Distribuidora de Embalagens", "Embalagens", "São José, Recife"],
      ["Açougue Central", "Açougue", "Casa Amarela, Recife"],
      ["Ceasa Recife", "Hortifrúti", "Curado, Recife"],
    ];
    for (const [i, p] of places.entries())
      await q(
        "INSERT INTO locations(id,name,type,neighborhood_city) VALUES($1,$2,$3,$4)",
        [`l${i}`, ...p],
      );
    for (const [i, a] of catalog.entries())
      await q(
        "INSERT INTO items(id,name,category,unit,current_stock,min_stock,ideal_stock,deduction_mode) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
        [`i${i}`, ...a.slice(0, 7)],
      );
    for (const [i, item] of catalog.entries()) if (Number(item[3]) > 0)
      await q(`INSERT INTO stock_movements(id,item_id,user_id,user_name,user_role,operation_id,movement_type,quantity,stock_before,stock_after,reason)
        VALUES($1,$2,'master','Camila Andrade','ADM_MASTER',$3,'INITIAL',$4,0,$4,'Saldo inicial da demonstração')`,
        [`seed-movement-i${i}`,`i${i}`,`seed-opening-i${i}`,item[3]]);
    for (const [i, index] of [0, 1, 2, 6, 10, 8, 13, 18].entries()) {
      const a = catalog[index];
      await q(
        `INSERT INTO purchase_requests(id,item_id,request_type,reported_remaining_qty,suggested_qty,priority,notes,status,requested_by_user_id) VALUES($1,$2,$3,$4,$5,$6,$7,'PENDING','operador')`,
        [
          `r${i}`,
          `i${index}`,
          i < 3 ? "LOW_STOCK_X" : "BUY_ITEM",
          i < 3 ? a[3] : null,
          Number(a[5]) - Number(a[3]),
          i < 3 ? "URGENTE" : "NORMAL",
          i === 0 ? "Precisamos para o turno da noite." : "",
        ],
      );
    }
    for (let l = 0; l < 5; l++) {
      for (let d = 0; d < 2; d++) {
        const id = `p${l}-${d}`,
          loc = `l${l}`,
          date = new Date(
            Date.now() - (d * 13 + l + 1) * 86400000,
          ).toISOString();
        const rows = catalog.flatMap((a, i) =>
          l < 2 ||
          (l === 2 && a[1] === "Embalagens") ||
          (l === 3 && a[1] === "Proteínas") ||
          (l === 4 && a[1] === "Hortifrúti")
            ? [
                [
                  i,
                  a[2],
                  Math.max(
                    1,
                    Number(a[7]) +
                      (((i + l * 3 + d) % 7) - 3) *
                        Math.round(Number(a[7]) * 0.025),
                  ),
                ],
              ]
            : [],
        );
        const sum = rows.reduce((s, a) => s + Number(a[2]) * 3, 0);
        await q(
          `INSERT INTO purchases(id,location_id,buyer_user_id,subtotal_cents,discount_cents,extra_fee_cents,total_cents,stock_updated,status,completed_at) VALUES($1,$2,'comprador',$3,0,0,$3,true,'COMPLETED',$4)`,
          [id, loc, sum, date],
        );
        for (const [i, u, p] of rows)
          await q(
            "INSERT INTO purchase_items(id,purchase_id,item_id,location_id,quantity,unit,unit_price_cents,total_price_cents,created_at) VALUES($1,$2,$3,$4,3,$5,$6,$7,$8)",
            [`${id}-${i}`, id, `i${i}`, loc, u, p, Number(p) * 3, date],
          );
      }
    }
    await q(
      "INSERT INTO recipes(id,name,consumer_code) VALUES ('rec1','Yakisoba de frango','YAK-FRANGO')",
    );
    await q(
      "INSERT INTO recipe_items(recipe_id,item_id,quantity) VALUES ('rec1','i0',0.18),('rec1','i3',0.25),('rec1','i1',1),('rec1','i2',0.03)",
    );
    await q(
      "INSERT INTO audit_logs(id,user_id,user_name,user_role,action,entity_type,entity_id,entity_name,new_data,device_type) VALUES('seed','admin','Mariana Costa','ADM','CREATE','recipes','rec1','Yakisoba de frango','{}','DESKTOP')",
    );
  });
}
if (process.argv[1]?.endsWith("/seed.mjs")) {
  const password = process.env.SEED_PASSWORD;
  if (!password || password.length < 12)
    throw new Error("Defina SEED_PASSWORD com pelo menos 12 caracteres.");
  await migrate();
  await seed(password);
  await db.end?.();
  await db.close?.();
}
