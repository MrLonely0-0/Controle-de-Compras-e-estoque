import express from "express";
import { randomUUID as id, createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  query,
  tx,
  migrate,
  embedded,
  verify,
  hash,
  listenChanges,
} from "./db.mjs";
import { seed } from "./seed.mjs";
import {
  assignLegacyRowsToBranch,
  backfillOpeningStockLedger,
  initializeNordeschinaFromLegacy,
} from "./branch-migration.mjs";
import { resolve } from "node:path";
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));
const prod = process.env.NODE_ENV === "production",
  secure = prod || process.env.SECURE_COOKIE === "1";
if (process.env.TRUST_PROXY === "1") app.set("trust proxy", 1);
app.use((_r, s, n) => {
  s.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
  });
  if (prod)
    s.set({
      "Content-Security-Policy":
        "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'",
      "Strict-Transport-Security": "max-age=31536000",
    });
  n();
});
const roles = ["ADM_MASTER", "ADM", "OPERADOR", "COMPRADOR", "NUTRICIONISTA"];
const defaultCategories = ["Embalagens","Proteínas","Hortifrúti","Mercearia","Bebidas","Molhos","Limpeza","Descartáveis"];
const managers = roles.slice(0, 2),
  stock = [...managers, "OPERADOR"],
  buyers = [...managers, "COMPRADOR"],
  recipeEditors = [...managers, "NUTRICIONISTA"];
const unit = z.enum(["un", "kg", "g", "L", "ml", "cx", "pct"]);
const qty = z
  .number()
  .min(0)
  .max(1000000)
  .refine(
    (n) => Math.abs(n * 1000 - Math.round(n * 1000)) < 0.00001,
    "Use até três casas decimais",
  );
const positive = qty.refine((n) => n > 0, "Informe uma quantidade positiva");
const cents = z.number().int().min(0).max(100000000);
const text = z.string().trim().min(1).max(150);
const reason = z.string().trim().min(1,"Informe um motivo para a movimentação.").max(500,"O motivo pode ter até 500 caracteres.");
const key = z.string().min(1).max(100);
const notes = z.string().trim().max(500).default("");
const salesChannel = z.enum(["Consumer", "MenuDino", "99Food", "iFood"]);
const sale = z.object({
  channel: salesChannel,
  channels: z.array(salesChannel).min(1).max(4).optional(),
  externalId: z.string().trim().max(150).default(""),
  lines: z
    .array(
      z.object({ code: text, quantity: z.number().int().min(1).max(10000) }),
    )
    .min(1)
    .max(200),
  includeManual: z.boolean().default(false),
}).refine((value) => !value.channels || (new Set(value.channels).size === value.channels.length && value.channels[0] === value.channel), "Selecione canais sem repetição.");
const schemas = {
  reviewRegistration: z.discriminatedUnion("decision", [
    z.object({
      id: key,
      decision: z.literal("approve"),
      role: z.enum(["ADM", "OPERADOR", "COMPRADOR", "NUTRICIONISTA"]),
      branchIds: z.array(key).max(100).optional(),
    }),
    z.object({ id: key, decision: z.literal("reject") }),
  ]),
  item: z
    .object({
      id: key.optional(),
      version: z.iso.datetime().optional(),
      name: text,
      pdvCode: z.string().trim().max(150).optional(),
      category: text,
      unit,
      current: qty,
      min: qty,
      ideal: qty,
      mode: z.enum(["AUTO", "MANUAL"]),
      stockReason: z.string().trim().max(500).optional(),
      active: z.boolean().default(true),
    })
    .refine(
      (a) => a.ideal >= a.min,
      "O estoque ideal deve ser igual ou maior que o mínimo",
    )
    .refine(
      (a) => !a.id || !!a.version,
      "Reabra o insumo para carregar sua versão atual antes de salvar alterações.",
    ),
  request: z.object({
    itemId: key,
    remaining: qty.optional(),
    urgent: z.boolean(),
    notes,
  }),
  deduct: z.object({ itemId: key, quantity: positive, notes: reason }),
  location: z.object({
    id: key.optional(),
    name: text,
    type: text,
    neighborhood: text,
    address: z.string().trim().max(300).optional(),
    latitude: z.number().min(-90).max(90).nullable().optional(),
    longitude: z.number().min(-180).max(180).nullable().optional(),
    notes,
  }).refine((value) => (value.latitude == null) === (value.longitude == null), "Informe latitude e longitude juntas."),
  purchase: z.object({
    locationId: key,
    discount: cents,
    fee: cents,
    updateStock: z.boolean(),
    lines: z
      .array(
        z.object({
          requestId: key,
          quantity: positive,
          unit: unit.optional(),
          unitPrice: cents,
          total: cents,
          priceBasis: z.enum(["unit", "total"]),
        }),
      )
      .min(1)
      .max(100),
  }),
  sale,
  catalogProduct: z.object({ id: key.optional(), name: text, code: text, price: cents.nullable(), kind: z.enum(["PRODUCT", "COMBO"]), options: z.array(z.object({ productId: key, price: cents.nullable() })).max(200).default([]) }).refine(v => v.kind === "COMBO" || v.options.length === 0, "Apenas combos podem ter opções.").refine(v => new Set(v.options.map(o => o.productId)).size === v.options.length, "Opções duplicadas."),
  catalogArchive: z.object({ id: key }),
  recipeArchive: z.object({ id: key }),
  recipe: z.object({
    id: key.optional(),
    name: text,
    code: text,
    reviewed: z.boolean().optional(),
    additionalCostCents: cents.nullable().optional(),
    yieldQuantity: positive.nullable().optional(),
    salePriceCents: cents.nullable().optional(),
    items: z
      .array(z.object({ itemId: key, quantity: positive, costCents: cents.nullable().optional() }))
      .min(1)
      .max(100),
  }),
  branchCreate: z.object({
    name: text,
    kind: z.enum(["MATRIZ", "FILIAL"]),
    address: z.string().trim().max(300).default(""),
    logoUrl: z.string().trim().max(500).default("").refine(v => !v || (URL.canParse(v) && new URL(v).protocol === "https:"), "O logotipo deve usar uma URL HTTPS."),
    brandColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).default("#b94719"),
  }),
  branchUpdate: z.object({
    id: key,
    name: text,
    kind: z.enum(["MATRIZ", "FILIAL"]),
    address: z.string().trim().max(300).default(""),
    logoUrl: z.string().trim().max(500).default("").refine(v => !v || (URL.canParse(v) && new URL(v).protocol === "https:"), "O logotipo deve usar uma URL HTTPS."),
    brandColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).default("#b94719"),
    active: z.boolean(),
  }),
  branchAssignLegacy: z.object({ branchId: key }),
  user: z.object({
    id: key.optional(),
    name: text,
    email: z.string().email().max(150),
    role: z.enum(roles),
    active: z.boolean(),
    password: z.string().min(12).max(128).optional(),
    branchIds: z.array(key).max(100).optional(),
  }),
  settings: z.object({
    autoMinRequests: z.boolean(),
    allowManualInSales: z.boolean(),
  }),
  deleteItem: z.object({ id: key }),
  importStock: z.object({ rows: z.array(z.object({
    itemId: key.nullable(), name: text, pdvCode: z.string().trim().max(150).default(""),
    category: text, unit, quantity: positive,
  })).min(1).max(200) }),
  categoryCreate: z.object({ name: text }),
  categoryDelete: z.object({ name: text }),
  deleteUser: z.object({ id: key }),
  claim: z.object({ id: key, claimed: z.boolean() }),
  cancel: z.object({ id: key }),
};
const permissions = {
  reviewRegistration: ["ADM_MASTER"],
  item: managers,
  importStock: managers,
  request: [...managers, "OPERADOR", "COMPRADOR"],
  deduct: stock,
  location: buyers,
  purchase: buyers,
  sale: stock,
  recipe: recipeEditors,
  catalogProduct: managers,
  catalogArchive: managers,
  recipeArchive: recipeEditors,
  user: ["ADM_MASTER"],
  branchCreate: ["ADM_MASTER"],
  branchUpdate: ["ADM_MASTER"],
  branchAssignLegacy: ["ADM_MASTER"],
  settings: ["ADM_MASTER"],
  deleteItem: ["ADM_MASTER"],
  categoryCreate: managers,
  categoryDelete: managers,
  deleteUser: ["ADM_MASTER"],
  claim: buyers,
  cancel: managers,
};
const fail = (message, status = 400) =>
  Object.assign(new Error(message), { status });
const unitMeasures = {
  g: { family: "mass", factor: 1 }, kg: { family: "mass", factor: 1000 },
  ml: { family: "volume", factor: 1 }, L: { family: "volume", factor: 1000 },
};
function convertQuantity(quantity, from, to) {
  if (from === to) return quantity;
  const source = unitMeasures[from], target = unitMeasures[to];
  if (!source || !target || source.family !== target.family)
    throw fail(`Não é possível converter ${from} para ${to}.`, 400);
  return quantity * source.factor / target.factor;
}
async function setBranchContext(client, user, branchId, extra = {}) {
  await client.query(
    "SELECT set_config('app.user_role',$1,true),set_config('app.user_id',$2,true),set_config('app.branch_id',$3,true),set_config('app.seed_unassigned',$4,true),set_config('app.transfer_target',$5,true),set_config('app.allow_master_audit',$6,true)",
    [user.role, user.id, branchId || "", extra.seed ? "on" : "off", extra.transferTarget || "", extra.allowMasterAudit ? "on" : "off"],
  );
}
function requireWritableBranch(request) {
  if (!request.branchId || request.branchId === "__unassigned__" || !request.branchActive)
    throw fail("Selecione uma filial ativa antes de fazer alterações. Dados sem filial ou de filiais inativas são somente leitura.", 409);
  return request.branchId;
}
async function branchTx(request, callback, branchId = request.branchId, extra = {}) {
  return tx(async client => {
    await setBranchContext(client, request.user, branchId, extra);
    return callback(client);
  });
}
const one = async (c, s, p = []) => {
  const r = (await c.query(s, p)).rows[0];
  if (!r) throw fail("Registro não encontrado.", 404);
  return r;
};
const signature = (token) => createHash("sha256").update(token).digest("hex");
const cookie = (r) =>
  r.headers.cookie?.match(/(?:^|; )session=([a-f0-9]{64})(?:;|$)/)?.[1];
const sessionCookie = { httpOnly: true, sameSite: "lax", secure, path: "/" };
app.use("/api", (r, s, n) => {
  s.set("Cache-Control", "no-store");
  if (!["GET", "HEAD", "OPTIONS"].includes(r.method)) {
    const origin = r.get("origin");
    const host = r.get("host");
    if (origin && (!URL.canParse(origin) || new URL(origin).host !== host))
      return n(fail("Origem inválida.", 403));
    if (!r.is("application/json")) return n(fail("Use application/json.", 415));
  }
  n();
});
const attempts = new Map();
app.post("/api/login", async (r, s) => {
  const now = Date.now();
  for (const [k, v] of attempts) if (v.until < now) attempts.delete(k);
  const ip = r.ip || "";
  const a = attempts.get(ip) || { count: 0, until: now + 60000 };
  if (a.count++ >= 10) {
    if (a.count === 11) await query("INSERT INTO security_events(id,kind) VALUES($1,'LOGIN_THROTTLED')", [id()]);
    attempts.set(ip, a);
    throw fail("Muitas tentativas. Aguarde um minuto.", 429);
  }
  attempts.set(ip, a);
  const b = z
    .object({
      email: z.string().email().max(150),
      password: z.string().min(1).max(128),
    })
    .parse(r.body);
  const u = (
    await query("SELECT * FROM users WHERE email=$1 AND active", [
      b.email.toLowerCase(),
    ])
  ).rows[0];
  if (!u || !verify(b.password, u.password_hash)) {
    await query("INSERT INTO security_events(id,kind) VALUES($1,'LOGIN_FAILURE')", [id()]);
    throw fail("E-mail ou senha inválidos.", 401);
  }
  attempts.delete(ip);
  const raw = randomBytes(32).toString("hex");
  await query("INSERT INTO sessions VALUES($1,$2,now()+interval '7 days')", [
    signature(raw),
    u.id,
  ]);
  await query("INSERT INTO security_events(id,kind,user_id) VALUES($1,'LOGIN_SUCCESS',$2)", [id(), u.id]);
  s.cookie("session", raw, { ...sessionCookie, maxAge: 604800000 });
  s.json({ id: u.id, name: u.name, role: u.role });
});
const registrationAttempts = new Map();
app.post("/api/register", async (r, s) => {
  const now = Date.now();
  for (const [k, v] of registrationAttempts)
    if (v.until < now) registrationAttempts.delete(k);
  const ip = r.ip || "";
  const attempt = registrationAttempts.get(ip) || {
    count: 0,
    until: now + 60000,
  };
  if (attempt.count++ >= 5)
    throw fail("Muitas solicitações. Tente novamente em um minuto.", 429);
  registrationAttempts.set(ip, attempt);
  const b = z
    .object({
      name: z.string().trim().min(2).max(150),
      email: z.email().max(150),
      password: z.string().min(12).max(128),
    })
    .strict()
    .parse(r.body);
  const email = b.email.toLowerCase();
  await tx(async client => {
    // Serialize requests for one normalized e-mail, including races with another request.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('registration'),hashtext($1))", [email]);
    const result = await client.query(
      `INSERT INTO registrations(id,name,email,password_hash)
       SELECT $1,$2,$3,$4
       WHERE NOT EXISTS (
         SELECT 1 FROM users WHERE lower(email)=lower($3) AND deleted_at IS NULL
       )
         AND NOT EXISTS (
           SELECT 1 FROM registrations WHERE lower(email)=lower($3) AND status='PENDING'
         )
       ON CONFLICT DO NOTHING RETURNING id`,
      [id(), b.name, email, hash(b.password)],
    );
    if (result.rows.length) await client.query("SELECT pg_notify('changes','{}')");
  });
  s.status(202).json({
    message:
      "Se o e-mail estiver disponível, a solicitação ficará aguardando aprovação do ADM Master.",
  });
});
app.get("/api/environment", (_r, s) => s.json({ demo: !!embedded }));
// Configured by the administrator when a new desktop installer is published.
// Only stable numeric versions are accepted; no credentials or user input are exposed.
app.get("/api/desktop-version", (_r, s) => {
  const version = process.env.DESKTOP_LATEST_VERSION || "";
  s.json({ version: /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ? version : null });
});
app.use("/api", async (r, _s, n) => {
  const raw = cookie(r);
  if (!raw) throw fail("Entre para continuar.", 401);
  r.user = await oneOrUnauthorized(raw);
  n();
});
app.use("/api", async (r, _s, n) => {
  const requested = r.get("x-branch-id") || "";
  const isMaster = r.user.role === "ADM_MASTER";
  if (requested === "__unassigned__") {
    r.branchId = isMaster ? requested : null;
    return n();
  }
  let branchId = requested;
  if (!branchId && !isMaster) {
    const memberships = (await query(
      "SELECT b.id FROM user_branches ub JOIN branches b ON b.id=ub.branch_id WHERE ub.user_id=$1 AND b.active ORDER BY b.name",
      [r.user.id],
    )).rows;
    if (memberships.length === 1) branchId = memberships[0].id;
  } else if (!branchId && isMaster) {
    const branches = (await query("SELECT id FROM branches WHERE active ORDER BY name")).rows;
    if (branches.length === 1) branchId = branches[0].id;
    else if (branches.length === 0) branchId = "__unassigned__";
  }
  if (branchId) {
    const branch = isMaster
      ? (await query("SELECT id,active FROM branches WHERE id=$1", [branchId])).rows[0]
      : (await query("SELECT b.id,b.active FROM user_branches ub JOIN branches b ON b.id=ub.branch_id WHERE ub.user_id=$1 AND b.id=$2 AND b.active", [r.user.id,branchId])).rows[0];
    r.branchId = branch?.id || null;
    r.branchActive = branch?.active === true;
  } else { r.branchId = null; r.branchActive = false; }
  n();
});
async function oneOrUnauthorized(raw) {
  const u = (
    await query(
      "SELECT u.id,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE token=$1 AND expires_at>now() AND u.active",
      [signature(raw)],
    )
  ).rows[0];
  if (!u) throw fail("Sessão expirada.", 401);
  return u;
}
app.get("/api/security", async (r, s) => {
  if (r.user.role !== "ADM_MASTER") throw fail("Sem permissão.", 403);
  const [summary, events] = await Promise.all([
    query(`SELECT
      (SELECT count(*)::int FROM users WHERE active AND deleted_at IS NULL) active_users,
      (SELECT count(*)::int FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.expires_at>now() AND u.active AND u.deleted_at IS NULL) active_sessions,
      (SELECT count(*)::int FROM security_events WHERE kind='LOGIN_FAILURE' AND created_at > now()-interval '24 hours') failed_logins,
      (SELECT count(*)::int FROM security_events WHERE kind='LOGIN_THROTTLED' AND created_at > now()-interval '24 hours') throttled_logins,
      (SELECT count(*)::int FROM registrations WHERE status='PENDING') pending_registrations`),
    query(`SELECT e.kind,e.created_at,u.name FROM security_events e LEFT JOIN users u ON u.id=e.user_id ORDER BY e.created_at DESC LIMIT 50`),
  ]);
  s.json({ summary: summary.rows[0], events: events.rows });
});
app.post("/api/logout", async (r, s) => {
  await query("DELETE FROM sessions WHERE token=$1", [signature(cookie(r))]);
  s.clearCookie("session", sessionCookie).json({ ok: true });
});
const streams = new Set();
await migrate();
const migrationActor = { id: "__schema_migration__", role: "ADM_MASTER" };
try {
  await tx(client => initializeNordeschinaFromLegacy(client));
} catch (error) {
  if (!String(error.code || "").startsWith("23")) throw error;
  console.error("Migração automática do legado não concluída; os dados foram mantidos sem alteração:", error.message);
}
await tx(client => backfillOpeningStockLedger(
  client,
  (branchId, extra) => setBranchContext(client, migrationActor, branchId, extra),
));
// Limit retention; failed attempts never include passwords, e-mail addresses or IPs.
const pruneSecurityEvents = () => query("DELETE FROM security_events WHERE created_at < now() - interval '30 days'").catch((error) => console.error("Falha ao expirar eventos de segurança:", error.message));
await pruneSecurityEvents();
setInterval(pruneSecurityEvents, 60 * 60 * 1000).unref();
if (embedded) await seed("Nordeschina2026!");
await listenChanges(() => {
  for (const s of streams) s.write("event: change\ndata: {}\n\n");
});
app.get("/api/events", (r, s) => {
  s.set({
    "Content-Type": "text/event-stream",
    "X-Accel-Buffering": "no",
    Connection: "keep-alive",
  });
  s.flushHeaders();
  s.write("event: change\ndata: {}\n\n");
  streams.add(s);
  const timer = setInterval(async () => {
    try {
      await oneOrUnauthorized(cookie(r));
      s.write(": ping\n\n");
    } catch {
      s.end();
    }
  }, 20000);
  s.on("close", () => {
    streams.delete(s);
    clearInterval(timer);
  });
});
app.get("/api/state", async (r, s) => {
  const role = r.user.role;
  const branches = role === "ADM_MASTER"
    ? (await query("SELECT * FROM branches ORDER BY active DESC,kind='MATRIZ' DESC,name")).rows
    : (await query("SELECT b.* FROM branches b JOIN user_branches ub ON ub.branch_id=b.id WHERE ub.user_id=$1 AND b.active ORDER BY b.kind='MATRIZ' DESC,b.name", [r.user.id])).rows;
  const legacy = role === "ADM_MASTER"
    ? await branchTx(r, async client => (await client.query(`
        SELECT (
          (SELECT count(*) FROM items WHERE branch_id IS NULL) + (SELECT count(*) FROM stock_movements WHERE branch_id IS NULL) + (SELECT count(*) FROM catalog_products WHERE branch_id IS NULL) +
          (SELECT count(*) FROM recipes WHERE branch_id IS NULL) + (SELECT count(*) FROM recipe_items WHERE branch_id IS NULL) +
          (SELECT count(*) FROM catalog_combo_options WHERE branch_id IS NULL) + (SELECT count(*) FROM purchase_requests WHERE branch_id IS NULL) +
          (SELECT count(*) FROM locations WHERE branch_id IS NULL) + (SELECT count(*) FROM purchases WHERE branch_id IS NULL) +
          (SELECT count(*) FROM purchase_items WHERE branch_id IS NULL) + (SELECT count(*) FROM sales_deductions WHERE branch_id IS NULL) +
          (SELECT count(*) FROM audit_logs WHERE branch_id IS NULL AND entity_type NOT IN ('users','registrations','branches','branch_settings'))
        )::int AS count
      `)).rows[0].count, "__unassigned__")
    : 0;
  const user = {
    ...r.user,
    branch_ids: role === "ADM_MASTER"
      ? []
      : (await query("SELECT branch_id FROM user_branches WHERE user_id=$1 ORDER BY branch_id", [r.user.id])).rows.map(row => row.branch_id),
  };
  const data = await branchTx(r, async c => {
    const q = async (sql, p = []) => (await c.query(sql, p)).rows;
    const base = {
      user,
      branches,
      active_branch: r.branchId && r.branchId !== "__unassigned__" ? branches.find(branch => branch.id === r.branchId) || null : null,
      branch_required: !r.branchId,
      branch_read_only: r.branchId === "__unassigned__" || (!!r.branchId && !r.branchActive),
      unassigned_selected: r.branchId === "__unassigned__",
      has_unassigned_data: legacy > 0,
      unassigned_count: legacy,
      categories: (await q(`
        SELECT name FROM category_catalog c
        WHERE c.name=ANY($1::text[])
          AND NOT EXISTS (SELECT 1 FROM branch_categories hidden WHERE hidden.branch_id=app_current_branch_id() AND hidden.name=c.name AND NOT hidden.active)
        UNION
        SELECT name FROM branch_categories WHERE app_branch_visible(branch_id) AND active
        ORDER BY name
      `,[defaultCategories])).map(row => row.name),
      settings: (await q("SELECT auto_min_requests,allow_manual_in_sales FROM branch_settings WHERE branch_id=app_current_branch_id() LIMIT 1"))[0] || { auto_min_requests: true, allow_manual_in_sales: true },
      items: [], requests: [], locations: [], history: [], purchases: [], recipes: [], catalog: [], audit: [], movements: [],
      registrations: [], users: [],
    };
    if (role === "ADM_MASTER") {
      base.registrations = await q("SELECT id,name,email,status,created_at,reviewed_at,approved_role FROM registrations ORDER BY created_at DESC");
      base.users = await q(`SELECT u.id,u.name,u.email,u.role,u.active,coalesce(array_agg(ub.branch_id) FILTER (WHERE ub.branch_id IS NOT NULL),'{}') AS branch_ids FROM users u LEFT JOIN user_branches ub ON ub.user_id=u.id WHERE u.deleted_at IS NULL GROUP BY u.id ORDER BY u.name`);
    }
    if (base.branch_required) return base;
    base.items = await q(
      role === "NUTRICIONISTA"
        ? "SELECT id,name,unit,active FROM items WHERE app_branch_visible(branch_id) ORDER BY CASE WHEN id LIKE 'i%' THEN length(id) ELSE 999 END,id"
        : "SELECT * FROM items WHERE app_branch_visible(branch_id) ORDER BY CASE WHEN id LIKE 'i%' THEN length(id) ELSE 999 END,id",
    );
    if (stock.includes(role)) base.movements = await q(`
      SELECT m.id,m.item_id,i.name item_name,i.unit,m.user_id,m.user_name,m.user_role,
        m.operation_id,m.movement_type,m.quantity,m.stock_before,m.stock_after,
        m.reason,m.source_id,m.created_at
      FROM stock_movements m JOIN items i ON i.id=m.item_id
      WHERE app_branch_visible(m.branch_id) AND app_branch_visible(i.branch_id)
      ORDER BY m.created_at DESC,m.id DESC LIMIT 100
    `);
    if (role !== "NUTRICIONISTA") base.requests = await q(
      `SELECT p.*,u.name requested_by FROM purchase_requests p LEFT JOIN users u ON u.id=p.requested_by_user_id WHERE app_branch_visible(p.branch_id) ORDER BY p.created_at DESC,p.id`,
    );
    if (buyers.includes(role)) {
      base.locations = await q("SELECT * FROM locations WHERE app_branch_visible(branch_id) ORDER BY name");
      base.history = await q(`SELECT pi.*,l.name location_name FROM purchase_items pi JOIN purchases p ON p.id=pi.purchase_id JOIN locations l ON l.id=pi.location_id WHERE p.status='COMPLETED' AND app_branch_visible(pi.branch_id) AND app_branch_visible(p.branch_id) AND app_branch_visible(l.branch_id) ORDER BY pi.created_at DESC,pi.id`);
      base.purchases = await q("SELECT p.*,l.name location_name FROM purchases p JOIN locations l ON l.id=p.location_id WHERE app_branch_visible(p.branch_id) AND app_branch_visible(l.branch_id) ORDER BY completed_at DESC");
    }
    if (stock.includes(role) || recipeEditors.includes(role)) {
      base.recipes = await q("SELECT r.*,coalesce((SELECT jsonb_agg(to_jsonb(ri)) FROM recipe_items ri WHERE ri.recipe_id=r.id AND app_branch_visible(ri.branch_id)),'[]') items FROM recipes r WHERE app_branch_visible(r.branch_id) AND r.active ORDER BY name");
      base.catalog = role === "NUTRICIONISTA"
        ? await q("SELECT id,name,pdv_code,kind,active,NULL::integer price_cents,'[]'::jsonb options FROM catalog_products WHERE app_branch_visible(branch_id) AND active AND kind='PRODUCT' ORDER BY name")
        : await q("SELECT p.*,coalesce((SELECT jsonb_agg(to_jsonb(o) ORDER BY o.product_id) FROM catalog_combo_options o WHERE o.combo_id=p.id AND app_branch_visible(o.branch_id)),'[]') options FROM catalog_products p WHERE app_branch_visible(p.branch_id) AND p.active ORDER BY p.name");
    }
    if (managers.includes(role)) base.audit = await q("SELECT * FROM audit_logs WHERE app_branch_visible(branch_id) AND ($1='ADM_MASTER' OR user_role<>'ADM_MASTER') ORDER BY created_at DESC", [role]);
    return base;
  }, r.branchId);
  if (role === "ADM_MASTER" && r.branchId && r.branchId !== "__unassigned__") {
    const globalAudit = await branchTx(r, async client => (await client.query(`
      SELECT * FROM audit_logs
      WHERE branch_id IS NULL AND entity_type IN ('users','registrations','branches','branch_settings')
      ORDER BY created_at DESC,id
    `)).rows, "__unassigned__");
    data.audit = [...data.audit, ...globalAudit].sort((a,b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  }
  s.json(data);
});
async function plan(c, b, lock = false) {
  if (
    b.includeManual &&
    !(await one(c, "SELECT allow_manual_in_sales FROM branch_settings WHERE branch_id=app_current_branch_id()"))
      .allow_manual_in_sales
  )
    throw fail(
      "A operação não permite incluir insumos manuais ao lançar vendas.",
      403,
    );
  const map = {};
  for (const line of b.lines) {
    const recipe = await one(
      c,
      "SELECT * FROM recipes WHERE app_branch_visible(branch_id) AND consumer_code=$1",
      [line.code],
    );
    const catalogEntry = (await c.query("SELECT active,kind FROM catalog_products WHERE app_branch_visible(branch_id) AND pdv_code=$1", [line.code])).rows[0];
    if (catalogEntry && (!catalogEntry.active || catalogEntry.kind === "COMBO")) throw fail("Produto excluído ou combo sem seleção detalhada; não é possível baixar automaticamente.", 409);
    if (!recipe.active) throw fail("Ficha excluída; não é possível registrar vendas.", 409);
    if (recipe.review_required) throw fail(`A ficha ${recipe.name} precisa ser revisada antes de registrar vendas.`, 409);
    const inactive = (await c.query("SELECT 1 FROM recipe_items ri JOIN items i ON i.id=ri.item_id WHERE ri.recipe_id=$1 AND app_branch_visible(ri.branch_id) AND app_branch_visible(i.branch_id) AND NOT i.active LIMIT 1", [recipe.id])).rows.length;
    if (inactive) throw fail(`A ficha ${recipe.name} contém insumo inativo; revise antes de registrar vendas.`, 409);
    const rows = (
      await c.query(
        "SELECT i.*,ri.quantity FROM recipe_items ri JOIN items i ON i.id=ri.item_id WHERE ri.recipe_id=$1 AND app_branch_visible(ri.branch_id) AND app_branch_visible(i.branch_id) AND i.active AND ($2 OR i.deduction_mode='AUTO')",
        [recipe.id, b.includeManual],
      )
    ).rows;
    if (!rows.length) throw fail(`A ficha ${recipe.name} não possui insumos elegíveis para baixa. Confira a ficha e a configuração de baixa manual.`, 409);
    for (const i of rows) {
      map[i.id] ??= 0;
      map[i.id] += Math.round(Number(i.quantity) * 1000) * line.quantity;
    }
  }
  const out = [];
  for (const k of Object.keys(map).sort()) {
    const i = await one(
      c,
      "SELECT * FROM items WHERE app_branch_visible(branch_id) AND id=$1" + (lock ? " FOR UPDATE" : ""),
      [k],
    );
    out.push({ item: i, quantity: map[k] / 1000 });
  }
  return out;
}
app.post("/api/preview-sale", async (r, s) => {
  if (!stock.includes(r.user.role)) throw fail("Sem permissão.", 403);
  const branchId = requireWritableBranch(r);
  s.json(await branchTx(r, client => plan(client, sale.parse(r.body)), branchId));
});
app.post("/api/commands/:type", async (r, s) => {
  const t = r.params.type;
  if (!Object.hasOwn(schemas, t)) throw fail("Operação desconhecida.", 404);
  if (!permissions[t].includes(r.user.role)) throw fail("Sem permissão.", 403);
  const { operationId, data } = z
    .object({ operationId: z.string().uuid(), data: z.unknown() })
    .parse(r.body);
  const b = schemas[t].parse(data);
  const u = r.user;
  const globalCommand = ["user", "deleteUser", "reviewRegistration", "branchCreate", "branchUpdate", "branchAssignLegacy"].includes(t);
  const branchId = globalCommand ? (r.branchId || (u.role === "ADM_MASTER" ? "__unassigned__" : "")) : requireWritableBranch(r);
  await tx(async (c) => {
    await setBranchContext(c, u, branchId, { allowMasterAudit: globalCommand && u.role === "ADM_MASTER" });
    const q = (sql, p = []) => c.query(sql, p);
    if (
      !(
        await q(
          "INSERT INTO operations VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id",
          [u.id, operationId],
        )
      ).rows.length
    )
      return;
    const audit = (action, entity, eid, name, old, next) =>
      q(
        "INSERT INTO audit_logs(id,user_id,user_name,user_role,action,entity_type,entity_id,entity_name,old_data,new_data,device_type) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [
          id(),
          u.id,
          u.name,
          u.role,
          action,
          entity,
          eid,
          name,
          old == null ? null : JSON.stringify(old),
          next == null ? null : JSON.stringify(next),
          /Android|iPhone|Mobile/i.test(r.get("user-agent") || "")
            ? "MOBILE_WEB"
            : "DESKTOP",
        ],
      );
    if (t === "branchCreate") {
      const k = id();
      const branch = await one(c, "INSERT INTO branches(id,name,kind,address,logo_url,brand_color) VALUES($1,$2,$3,$4,$5,$6) RETURNING *", [k,b.name,b.kind,b.address,b.logoUrl,b.brandColor]);
      await setBranchContext(c,u,k);
      await q("INSERT INTO branch_settings(branch_id,auto_min_requests,allow_manual_in_sales) SELECT $1,auto_min_requests,allow_manual_in_sales FROM operation_settings ON CONFLICT(branch_id) DO NOTHING", [k]);
      await audit("CREATE","branches",k,b.name,null,branch);
    }
    if (t === "branchUpdate") {
      const old = await one(c,"SELECT * FROM branches WHERE id=$1 FOR UPDATE",[b.id]);
      const branch = await one(c,"UPDATE branches SET name=$2,kind=$3,address=$4,logo_url=$5,brand_color=$6,active=$7 WHERE id=$1 RETURNING *",[b.id,b.name,b.kind,b.address,b.logoUrl,b.brandColor,b.active]);
      await setBranchContext(c,u,b.id,{allowMasterAudit:true});
      await audit("UPDATE","branches",b.id,b.name,old,branch);
    }
    if (t === "branchAssignLegacy") {
      const target = await one(c,"SELECT * FROM branches WHERE id=$1 AND active FOR UPDATE",[b.branchId]);
      const transferred = await assignLegacyRowsToBranch(
        c,
        target,
        (branchId, extra) => setBranchContext(c,u,branchId,extra),
      );
      await audit("UPDATE","branches",target.id,`Dados antigos atribuídos a ${target.name}`,null,transferred);
    }
    const getItem = (k) =>
      one(c, "SELECT * FROM items WHERE app_branch_visible(branch_id) AND id=$1 FOR UPDATE", [k]);
    const ensureCategory = async name => {
      const allowed = await q(`SELECT 1 FROM category_catalog c
        WHERE c.name=$1 AND c.name=ANY($2::text[])
          AND NOT EXISTS (SELECT 1 FROM branch_categories hidden WHERE hidden.branch_id=app_current_branch_id() AND hidden.name=c.name AND NOT hidden.active)
        UNION SELECT 1 FROM branch_categories WHERE app_branch_visible(branch_id) AND active AND name=$1 LIMIT 1`,[name,defaultCategories]);
      if (!allowed.rows.length) throw fail("A categoria não está disponível nesta filial.",409);
    };
    const newRequest = async (i, type, remaining, urgent, note) => {
      const k = id();
      const result = (
        await q(
          `INSERT INTO purchase_requests(id,item_id,request_type,reported_remaining_qty,suggested_qty,priority,notes,status,requested_by_user_id) VALUES($1,$2,$3,$4,greatest(0,$5::numeric-$6::numeric),$7,$8,'PENDING',$9) ON CONFLICT DO NOTHING RETURNING *`,
          [
            k,
            i.id,
            type,
            remaining,
            i.ideal_stock,
            remaining ?? i.current_stock,
            urgent ? "URGENTE" : "NORMAL",
            note,
            u.id,
          ],
        )
      ).rows[0];
      if (result)
        await audit(
          type === "LOW_STOCK_X" ? "REPORT_STOCK_X" : "REQUEST_PURCHASE",
          "purchase_requests",
          k,
          i.name,
          null,
          result,
        );
    };
    const auto = async (i) => {
      if (
        i.active &&
        Number(i.current_stock) < Number(i.min_stock) &&
        (await one(c, "SELECT auto_min_requests FROM branch_settings WHERE branch_id=app_current_branch_id()"))
          .auto_min_requests &&
        !(
          await q(
            "SELECT 1 FROM purchase_requests WHERE app_branch_visible(branch_id) AND item_id=$1 AND status IN ('PENDING','IN_CART') LIMIT 1",
            [i.id],
          )
        ).rows.length
      )
        await newRequest(
          i,
          "AUTO_MIN_STOCK",
          null,
          false,
          "Estoque abaixo do mínimo.",
        );
    };
    const recordMovement = async (item, next, movementType, note, sourceId = null) => {
      const before = Number(item.current_stock);
      const after = Number(next.current_stock);
      const delta = Math.round((after - before) * 1000) / 1000;
      if (!delta) return;
      await q(`INSERT INTO stock_movements
        (id,item_id,user_id,user_name,user_role,operation_id,movement_type,quantity,stock_before,stock_after,reason,source_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,[
          id(),item.id,u.id,u.name,u.role,operationId,movementType,delta,before,after,
          String(note || "Movimentação de estoque").trim().slice(0,500),sourceId,
        ]);
    };
    const change = async (i, value, action, note, movementType = "MANUAL_ADJUSTMENT", sourceId = null) => {
      if (value < 0 && !i.active) throw fail("Insumo inativo.");
      const n = await one(
        c,
        "UPDATE items SET current_stock=round(current_stock+$2::numeric,3),updated_at=now() WHERE app_branch_visible(branch_id) AND id=$1 AND current_stock+$2::numeric>=0 RETURNING *",
        [i.id, value],
      ).catch((e) => {
        if (e.status === 404) {
          const formatQty = amount => Number(amount).toLocaleString("pt-BR",{maximumFractionDigits:3});
          throw fail(`Saldo insuficiente para ${i.name}. Disponível: ${formatQty(i.current_stock)} ${i.unit}; solicitado: ${formatQty(Math.abs(value))} ${i.unit}.`, 409);
        }
        throw e;
      });
      await audit(action, "items", i.id, i.name, i, { ...n, notes: note });
      await recordMovement(i,n,movementType,note,sourceId);
      return n;
    };
    if (t === "importStock") {
      const targets = b.rows.filter((row) => row.itemId).map((row) => row.itemId);
      const codes = b.rows.filter((row) => row.pdvCode).map((row) => row.pdvCode);
      if (new Set(targets).size !== targets.length || new Set(codes).size !== codes.length)
        throw fail("A planilha contém itens ou códigos PDV repetidos. Agrupe as quantidades antes de importar.");
      for (const row of [...b.rows].sort((a, b) => (a.itemId || a.pdvCode).localeCompare(b.itemId || b.pdvCode))) {
        await ensureCategory(row.category);
        if (row.itemId) {
          const old = await getItem(row.itemId);
          if (!old.active) throw fail(`Insumo inativo: ${old.name}.`, 409);
          if (old.unit !== row.unit) throw fail(`Unidade diferente para ${old.name}; revise a planilha.`, 409);
          if (row.pdvCode && old.pdv_code && old.pdv_code !== row.pdvCode) throw fail(`O código PDV de ${old.name} mudou. Revise o vínculo.`, 409);
          if (row.pdvCode && !old.pdv_code) {
            const linked = await one(c, "UPDATE items SET pdv_code=$2 WHERE app_branch_visible(branch_id) AND id=$1 RETURNING *", [old.id, row.pdvCode]);
            await audit("UPDATE", "items", old.id, old.name, old, linked);
          }
          await auto(await change(await getItem(row.itemId), row.quantity, "UPDATE", "Entrada por planilha", "IMPORT_IN"));
        } else {
          const k = id();
          const created = await one(c, "INSERT INTO items(id,name,pdv_code,category,unit,current_stock,min_stock,ideal_stock,deduction_mode,active) VALUES($1,$2,$3,$4,$5,$6,0,0,'MANUAL',true) RETURNING *", [k, row.name, row.pdvCode || null, row.category, row.unit, row.quantity]);
          await audit("CREATE", "items", k, row.name, null, created);
          await recordMovement({ ...created, current_stock: 0 }, created, "IMPORT_IN", "Saldo inicial por planilha", k);
        }
      }
    }
    if (t === "categoryCreate") {
      const standard = defaultCategories.find(name => name.toLocaleLowerCase("pt-BR") === b.name.toLocaleLowerCase("pt-BR"));
      const catalogMatch = standard ? null : (await q("SELECT name FROM category_catalog WHERE lower(name)=lower($1) LIMIT 1",[b.name])).rows[0]?.name;
      const name = standard || catalogMatch || b.name;
      const existing = await q(`SELECT 1 FROM category_catalog c
        WHERE c.name=ANY($2::text[]) AND lower(c.name)=lower($1)
          AND NOT EXISTS (SELECT 1 FROM branch_categories hidden WHERE hidden.branch_id=app_current_branch_id() AND hidden.name=c.name AND NOT hidden.active)
        UNION SELECT 1 FROM branch_categories WHERE app_branch_visible(branch_id) AND active AND lower(name)=lower($1) LIMIT 1`, [name,defaultCategories]);
      if (existing.rows.length) throw fail("Categoria já cadastrada nesta filial.", 409);
      await q("INSERT INTO category_catalog(name) VALUES($1) ON CONFLICT DO NOTHING", [name]);
      await q("INSERT INTO branch_categories(branch_id,name,active) VALUES(app_current_branch_id(),$1,true) ON CONFLICT(branch_id,name) DO UPDATE SET active=true", [name]);
      await audit("CREATE", "categories", name, name, null, { name });
    }
    if (t === "categoryDelete") {
      const item = (await q("SELECT 1 FROM items WHERE app_branch_visible(branch_id) AND category=$1 LIMIT 1", [b.name])).rows.length;
      if (item) throw fail("Categoria vinculada a insumos desta filial. Altere os insumos antes de excluir.",409);
      const standard = defaultCategories.find(name => name.toLocaleLowerCase("pt-BR") === b.name.toLocaleLowerCase("pt-BR"));
      let found;
      if (standard) {
        found = await q("INSERT INTO branch_categories(branch_id,name,active) VALUES(app_current_branch_id(),$1,false) ON CONFLICT(branch_id,name) DO UPDATE SET active=false RETURNING name",[standard]);
      } else {
        found = await q("DELETE FROM branch_categories WHERE app_branch_visible(branch_id) AND branch_id=app_current_branch_id() AND name=$1 AND active RETURNING name",[b.name]);
      }
      if (!found.rows.length) throw fail("Categoria inexistente nesta filial.",409);
      await audit("DELETE", "categories", b.name, b.name, { name: b.name }, null);
    }
    if (t === "item") {
      await ensureCategory(b.category);
      const k = b.id || id(),
        old = b.id ? await getItem(k) : null;
      if (
        old &&
        b.version &&
        new Date(old.updated_at).toISOString() !== b.version
      )
        throw fail(
          "O insumo mudou em outro dispositivo. Reabra a edição para carregar o saldo atual.",
          409,
        );
      if (
        old &&
        old.unit !== b.unit &&
        (await q("SELECT 1 FROM purchase_items WHERE app_branch_visible(branch_id) AND item_id=$1 LIMIT 1", [k]))
          .rows.length
      )
        throw fail(
          "Não é possível alterar a unidade de insumos com histórico.",
        );
      const previousStock = Number(old?.current_stock ?? 0);
      const stockDelta = Math.round((Number(b.current) - previousStock) * 1000) / 1000;
      const stockReason = b.stockReason?.trim() || "";
      if (stockDelta !== 0 && !stockReason)
        throw fail(old ? "Informe o motivo para ajustar o saldo do insumo." : "Informe o motivo para o saldo inicial do insumo.");
      const n = await one(
        c,
        `INSERT INTO items(id,name,category,unit,current_stock,min_stock,ideal_stock,deduction_mode,active,updated_at,pdv_code) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),$10) ON CONFLICT(id) DO UPDATE SET name=$2,category=$3,unit=$4,current_stock=$5,min_stock=$6,ideal_stock=$7,deduction_mode=$8,active=$9,updated_at=now(),pdv_code=$10 WHERE items.branch_id=app_current_branch_id() RETURNING *`,
        [
          k,
          b.name,
          b.category,
          b.unit,
          b.current,
          b.min,
          b.ideal,
          b.mode,
          b.active,
          b.pdvCode === undefined ? (old?.pdv_code ?? null) : (b.pdvCode || null),
        ],
      );
      await audit(old ? "UPDATE" : "CREATE", "items", k, b.name, old, n);
      if (stockDelta !== 0)
        await recordMovement(old || { ...n, current_stock: 0 }, n, old ? "MANUAL_ADJUSTMENT" : "INITIAL", stockReason, k);
      await auto(n);
    }
    if (t === "deleteItem") {
      const i = await getItem(b.id);
      await q("DELETE FROM items WHERE app_branch_visible(branch_id) AND id=$1", [i.id]);
      await audit("DELETE", "items", i.id, i.name, i, null);
    }
    if (t === "request") {
      if (b.remaining !== undefined && !stock.includes(u.role)) throw fail("Sem permissão para alterar o saldo do estoque.", 403);
      const i = await getItem(b.itemId);
      if (!i.active) throw fail("Insumo inativo.");
      if (b.remaining !== undefined) {
        await change(i, Number(b.remaining) - Number(i.current_stock), "REPORT_STOCK_X", b.notes || "Contagem física", "STOCK_COUNT");
      }
      await newRequest(
        i,
        b.remaining === undefined ? "BUY_ITEM" : "LOW_STOCK_X",
        b.remaining ?? null,
        b.urgent,
        b.notes,
      );
    }
    if (t === "deduct")
      await auto(
        await change(
          await getItem(b.itemId),
          -b.quantity,
          "STOCK_DEDUCTION",
          b.notes,
          "MANUAL_DEDUCTION",
        ),
      );
    if (t === "location") {
      if (b.id && !managers.includes(u.role))
        throw fail("Sem permissão para editar locais.", 403);
      const k = b.id || id(),
        old = b.id
          ? await one(c, "SELECT * FROM locations WHERE app_branch_visible(branch_id) AND id=$1 FOR UPDATE", [k])
          : null;
      const n = await one(
        c,
        `INSERT INTO locations(id,name,type,neighborhood_city,notes,address,latitude,longitude) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(id) DO UPDATE SET name=$2,type=$3,neighborhood_city=$4,notes=$5,address=$6,latitude=$7,longitude=$8 WHERE locations.branch_id=app_current_branch_id() RETURNING *`,
        [k, b.name, b.type, b.neighborhood, b.notes, b.address ?? old?.address ?? "", b.latitude === undefined ? (old?.latitude ?? null) : b.latitude, b.longitude === undefined ? (old?.longitude ?? null) : b.longitude],
      );
      await audit(old ? "UPDATE" : "CREATE", "locations", k, b.name, old, n);
    }
    if (t === "claim" || t === "cancel") {
      const old = await one(
        c,
        "SELECT * FROM purchase_requests WHERE app_branch_visible(branch_id) AND id=$1 FOR UPDATE",
        [b.id],
      );
      if (t === "claim" && !b.claimed && old.status === "PENDING") return;
      if (
        t === "claim" &&
        (old.status !== (b.claimed ? "PENDING" : "IN_CART") ||
          (!b.claimed && old.claimed_by_user_id !== u.id))
      )
        throw fail("A solicitação mudou em outro dispositivo.", 409);
      if (t === "cancel" && !["PENDING", "IN_CART"].includes(old.status))
        throw fail("Solicitação já encerrada.", 409);
      const n = await one(
        c,
        "UPDATE purchase_requests SET status=$2,claimed_by_user_id=$3 WHERE app_branch_visible(branch_id) AND id=$1 RETURNING *",
        [
          b.id,
          t === "cancel" ? "CANCELED" : b.claimed ? "IN_CART" : "PENDING",
          t === "claim" && b.claimed ? u.id : null,
        ],
      );
      const item = await one(c, "SELECT name FROM items WHERE app_branch_visible(branch_id) AND id=$1", [
        old.item_id,
      ]);
      await audit("UPDATE", "purchase_requests", b.id, item.name, old, n);
    }
    if (t === "purchase") {
      await one(c, "SELECT * FROM locations WHERE app_branch_visible(branch_id) AND id=$1", [b.locationId]);
      const keys = new Set(b.lines.map((l) => l.requestId));
      if (keys.size !== b.lines.length)
        throw fail("Itens duplicados no carrinho.");
      let subtotal = 0;
      for (const l of b.lines) {
        const requestedItem = await one(c, "SELECT i.unit FROM purchase_requests p JOIN items i ON i.id=p.item_id AND i.branch_id=app_current_branch_id() WHERE app_branch_visible(p.branch_id) AND p.id=$1", [l.requestId]);
        const purchaseUnit = l.unit || requestedItem.unit;
        convertQuantity(1, purchaseUnit, requestedItem.unit);
        const stockQuantity = convertQuantity(l.quantity, purchaseUnit, requestedItem.unit);
        if (Math.abs(stockQuantity * 1000 - Math.round(stockQuantity * 1000)) > 0.00001)
          throw fail(`A quantidade convertida para ${requestedItem.unit} precisa caber em até três casas decimais.`, 400);
        const milli = Math.round(l.quantity * 1000);
        if (
          (l.priceBasis === "unit" &&
            Math.round((milli * l.unitPrice) / 1000) !== l.total) ||
          (l.priceBasis === "total" &&
            Math.round((l.total * 1000) / milli) !== l.unitPrice)
        )
          throw fail("Preço e quantidade inconsistentes.");
        subtotal += l.total;
      }
      const total = subtotal - b.discount + b.fee;
      if (b.discount > subtotal || total > 2147483647 || subtotal > 2147483647)
        throw fail("Totais inválidos.");
      const k = id();
      const purchase = await one(
        c,
        "INSERT INTO purchases(id,location_id,buyer_user_id,subtotal_cents,discount_cents,extra_fee_cents,total_cents,stock_updated,status,completed_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'COMPLETED',now()) RETURNING *",
        [
          k,
          b.locationId,
          u.id,
          subtotal,
          b.discount,
          b.fee,
          total,
          b.updateStock,
        ],
      );
      const requests = [];
      for (const l of [...b.lines].sort((a, b) =>
        a.requestId.localeCompare(b.requestId),
      )) {
        const req = await one(
          c,
          "SELECT * FROM purchase_requests WHERE app_branch_visible(branch_id) AND id=$1 FOR UPDATE",
          [l.requestId],
        );
        if (
          req.status !== "PENDING" &&
          (req.status !== "IN_CART" || req.claimed_by_user_id !== u.id)
        )
          throw fail("Uma solicitação já foi assumida ou finalizada.", 409);
        requests.push({ l, req });
      }
      for (const { l, req } of requests.sort((a, b) =>
        a.req.item_id.localeCompare(b.req.item_id),
      )) {
        const i = await getItem(req.item_id);
        if (!i.active) throw fail(`Insumo inativo: ${i.name}.`, 409);
        const line = await one(
          c,
          "INSERT INTO purchase_items(id,purchase_id,item_id,location_id,quantity,unit,unit_price_cents,total_price_cents) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
          [
            id(),
            k,
            i.id,
            b.locationId,
            l.quantity,
            l.unit || i.unit,
            l.unitPrice,
            l.total,
          ],
        );
        await audit("CREATE", "purchase_items", line.id, i.name, null, line);
        if (b.updateStock)
          await change(i, convertQuantity(l.quantity, l.unit || i.unit, i.unit), "UPDATE", `Entrada de compra (${l.quantity} ${l.unit || i.unit})`, "PURCHASE_IN", k);
        const n = await one(
          c,
          "UPDATE purchase_requests SET status='BOUGHT',claimed_by_user_id=$2 WHERE app_branch_visible(branch_id) AND id=$1 RETURNING *",
          [req.id, u.id],
        );
        await audit("UPDATE", "purchase_requests", req.id, i.name, req, n);
      }
      await audit(
        "COMPLETE_PURCHASE",
        "purchases",
        k,
        "Compra finalizada",
        null,
        { ...purchase, lines: b.lines },
      );
    }
    if (t === "sale") {
      const channels = b.channels || [b.channel];
      await q("LOCK TABLE sales_deductions IN SHARE ROW EXCLUSIVE MODE");
      if (b.externalId && (await q("SELECT 1 FROM sales_deductions WHERE app_branch_visible(branch_id) AND external_id=$1 AND (channel=ANY($2::text[]) OR channels ?| $2::text[]) LIMIT 1", [b.externalId, channels])).rows.length)
        throw fail("Já existe uma saída com este identificador em um dos canais selecionados.", 409);
      const results = await plan(c, b, true);
      const k = id();
      const n = await one(
        c,
        "INSERT INTO sales_deductions(id,channel,external_id,lines,user_id,channels) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
        [k, b.channel, b.externalId || k, JSON.stringify(b.lines), u.id, JSON.stringify(channels)],
      );
      for (const l of results)
        await auto(
          await change(
            l.item,
            -l.quantity,
            "STOCK_DEDUCTION",
            `${channels.join(", ")} • ${b.externalId || k}`,
            "SALE_DEDUCTION",
            k,
          ),
        );
      await audit("CREATE", "sales_deductions", k, b.externalId || k, null, n);
    }
    if (t === "catalogProduct") {
      const k = b.id || id();
      const old = b.id ? await one(c, "SELECT * FROM catalog_products WHERE app_branch_visible(branch_id) AND id=$1 FOR UPDATE", [k]) : null;
      if (old && !old.active) throw fail("Produto excluído; não é possível editá-lo.", 409);
      if (old && old.kind !== b.kind && (await q("SELECT 1 FROM catalog_combo_options WHERE app_branch_visible(branch_id) AND product_id=$1 LIMIT 1", [k])).rows.length) throw fail("Remova o produto dos combos antes de mudar seu tipo.", 409);
      for (const option of b.options) {
        if (option.productId === k) throw fail("Combo não pode conter a si mesmo.");
        const product = await one(c, "SELECT id,kind,active FROM catalog_products WHERE app_branch_visible(branch_id) AND id=$1 FOR UPDATE", [option.productId]);
        if (!product.active || product.kind !== "PRODUCT") throw fail("Selecione produtos ativos como opções.");
      }
      const previousOptions = old ? (await q("SELECT * FROM catalog_combo_options WHERE app_branch_visible(branch_id) AND combo_id=$1", [k])).rows : [];
      const n = await one(c, "INSERT INTO catalog_products(id,name,pdv_code,price_cents,kind) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET name=$2,pdv_code=$3,price_cents=$4,kind=$5 WHERE catalog_products.branch_id=app_current_branch_id() RETURNING *", [k,b.name,b.code,b.price,b.kind]);
      if (old && old.pdv_code !== b.code) {
        const linked = (await q("SELECT * FROM recipes WHERE app_branch_visible(branch_id) AND consumer_code=$1 FOR UPDATE", [old.pdv_code])).rows[0];
        if (linked) {
          const updated = await one(c, "UPDATE recipes SET consumer_code=$1 WHERE app_branch_visible(branch_id) AND id=$2 RETURNING *", [b.code,linked.id]);
          await audit("UPDATE", "recipes", linked.id, linked.name, linked, updated);
        }
      }
      await q("DELETE FROM catalog_combo_options WHERE app_branch_visible(branch_id) AND combo_id=$1", [k]);
      for (const option of b.options) await q("INSERT INTO catalog_combo_options(combo_id,product_id,price_cents) VALUES($1,$2,$3)",[k,option.productId,option.price]);
      await audit(old ? "UPDATE" : "CREATE", "catalog_products", k, b.name, old ? {...old,options:previousOptions} : null, {...n,options:b.options});
    }
    if (t === "catalogArchive") {
      const old = await one(c,"SELECT * FROM catalog_products WHERE app_branch_visible(branch_id) AND id=$1 FOR UPDATE",[b.id]);
      if (!old.active) throw fail("Produto já excluído.",409);
      if ((await q("SELECT 1 FROM catalog_combo_options o JOIN catalog_products p ON p.id=o.combo_id AND app_branch_visible(p.branch_id) WHERE app_branch_visible(o.branch_id) AND o.product_id=$1 AND p.active LIMIT 1",[b.id])).rows.length) throw fail("Remova este produto dos combos ativos antes de excluí-lo.",409);
      const n = await one(c,"UPDATE catalog_products SET active=false WHERE app_branch_visible(branch_id) AND id=$1 RETURNING *",[b.id]);
      const linked = (await q("SELECT * FROM recipes WHERE app_branch_visible(branch_id) AND consumer_code=$1 AND active FOR UPDATE",[old.pdv_code])).rows[0];
      if (linked) { const archived = await one(c,"UPDATE recipes SET active=false WHERE app_branch_visible(branch_id) AND id=$1 RETURNING *",[linked.id]); await audit("DELETE","recipes",linked.id,linked.name,linked,archived); }
      await audit("DELETE","catalog_products",b.id,old.name,old,n);
    }
    if (t === "recipeArchive") {
      const old = await one(c,"SELECT * FROM recipes WHERE app_branch_visible(branch_id) AND id=$1 FOR UPDATE",[b.id]);
      if (!old.active) throw fail("Ficha já excluída.",409);
      const updated = await one(c,"UPDATE recipes SET active=false WHERE app_branch_visible(branch_id) AND id=$1 RETURNING *",[b.id]);
      await audit("DELETE","recipes",b.id,old.name,old,updated);
    }
    if (t === "recipe") {
      if (b.reviewed && b.code.startsWith("PENDENTE:")) throw fail("Substitua o código pendente pelo código PDV antes de habilitar a ficha.");
      const k = b.id || id();
      const before = b.id
        ? await one(c, "SELECT * FROM recipes WHERE app_branch_visible(branch_id) AND id=$1 FOR UPDATE", [k])
        : null;
      if (before && !before.active) throw fail("Ficha excluída; não é possível editá-la.",409);
      const old = before
        ? {
            ...before,
            items: (
              await q("SELECT * FROM recipe_items WHERE app_branch_visible(branch_id) AND recipe_id=$1", [k])
            ).rows,
          }
        : null;
      const n = await one(
        c,
        "INSERT INTO recipes(id,name,consumer_code,review_required,additional_cost_cents,yield_quantity,sale_price_cents) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET name=$2,consumer_code=$3,review_required=$4,additional_cost_cents=$5,yield_quantity=$6,sale_price_cents=$7 WHERE recipes.branch_id=app_current_branch_id() RETURNING *",
        [k, b.name, b.code, b.reviewed === undefined ? (before?.review_required ?? false) : !b.reviewed, b.additionalCostCents === undefined ? (before?.additional_cost_cents ?? null) : b.additionalCostCents, b.yieldQuantity === undefined ? (before?.yield_quantity ?? null) : b.yieldQuantity, b.salePriceCents === undefined ? (before?.sale_price_cents ?? null) : b.salePriceCents],
      );
      await q("DELETE FROM recipe_items WHERE app_branch_visible(branch_id) AND recipe_id=$1", [k]);
      for (const i of b.items)
        await q("INSERT INTO recipe_items(recipe_id,item_id,quantity,cost_cents) VALUES($1,$2,$3,$4)", [
          k,
          i.itemId,
          i.quantity,
          i.costCents === undefined ? (old?.items.find(item => item.item_id === i.itemId)?.cost_cents ?? null) : i.costCents,
        ]);
      await audit(old ? "UPDATE" : "CREATE", "recipes", k, b.name, old, {
        ...n,
        items: b.items,
      });
    }
    if (t === "settings") {
      const old = await one(c, "SELECT * FROM branch_settings WHERE branch_id=app_current_branch_id() FOR UPDATE");
      const n = await one(
        c,
        "UPDATE branch_settings SET auto_min_requests=$2,allow_manual_in_sales=$3 WHERE branch_id=$1 RETURNING *",
        [r.branchId, b.autoMinRequests, b.allowManualInSales],
      );
      await audit(
        "UPDATE",
        "branch_settings",
        r.branchId,
        "Regras da operação",
        old,
        n,
      );
    }
    if (t === "reviewRegistration") {
      const pending = await one(
        c,
        "SELECT * FROM registrations WHERE id=$1 FOR UPDATE",
        [b.id],
      );
      if (pending.status !== "PENDING")
        throw fail("Esta solicitação já foi revisada.", 409);
      const approve = b.decision === "approve";
      if (approve) {
        const existing = (await q(
          "SELECT id,deleted_at FROM users WHERE lower(email)=lower($1) ORDER BY id FOR UPDATE",
          [pending.email],
        )).rows;
        if (existing.length > 1)
          throw fail("Há mais de uma conta com este e-mail, incluindo variações de maiúsculas. Resolva a duplicidade antes de aprovar.", 409);

        let userId;
        if (existing.length) {
          if (!existing[0].deleted_at)
            throw fail(
              "Já há uma conta com esse e-mail. Use a gestão de usuários ou recuse esta solicitação.",
              409,
            );
          const restored = await q(
            `UPDATE users SET name=$2,email=$3,password_hash=$4,role=$5,
               active=true,deleted_at=NULL WHERE id=$1 AND deleted_at IS NOT NULL
             RETURNING id`,
            [existing[0].id, pending.name, pending.email, pending.password_hash, b.role],
          );
          if (!restored.rows.length)
            throw fail("A conta foi alterada durante a aprovação. Recarregue a tela e tente novamente.", 409);
          userId = restored.rows[0].id;
          await q("DELETE FROM sessions WHERE user_id=$1", [userId]);
          await q("DELETE FROM user_branches WHERE user_id=$1", [userId]);
        } else {
          const created = await q(
            "INSERT INTO users(id,name,email,password_hash,role,active) VALUES($1,$2,$3,$4,$5,true) ON CONFLICT(email) DO NOTHING RETURNING id",
            [id(), pending.name, pending.email, pending.password_hash, b.role],
          );
          if (!created.rows.length)
            throw fail(
              "Já há uma conta com esse e-mail. Use a gestão de usuários ou recuse esta solicitação.",
              409,
            );
          userId = created.rows[0].id;
        }

        const branchIds = b.branchIds || [];
        if (!branchIds.length) throw fail("Vincule o novo usuário a pelo menos uma filial.");
        if (new Set(branchIds).size !== branchIds.length) throw fail("Filiais duplicadas.");
        const validBranches = await q("SELECT id FROM branches WHERE active AND id=ANY($1::text[])",[branchIds]);
        if (validBranches.rows.length !== branchIds.length) throw fail("Selecione somente filiais ativas.");
        for (const branchId of branchIds) await q("INSERT INTO user_branches(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[userId,branchId]);
      }
      const next = await one(
        c,
        "UPDATE registrations SET status=$2,approved_role=$3,password_hash=NULL,reviewed_at=now(),reviewed_by=$4 WHERE id=$1 RETURNING id,status,approved_role,reviewed_at",
        [
          b.id,
          approve ? "APPROVED" : "REJECTED",
          approve ? b.role : null,
          u.id,
        ],
      );
      await audit(
        "UPDATE",
        "registrations",
        b.id,
        pending.name,
        { status: pending.status, email: pending.email },
        next,
      );
    }
    if (t === "deleteUser" || t === "user") {
      await q("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE");
      const actor = await one(c, "SELECT role,active,deleted_at FROM users WHERE id=$1", [u.id]);
      if (!actor.active || actor.deleted_at || actor.role !== "ADM_MASTER")
        throw fail("Sem permissão.", 403);
    }
    if (t === "deleteUser") {
      if (b.id === u.id) throw fail("Você não pode excluir sua própria conta.");
      const old = await one(c, "SELECT id,name,email,role,active FROM users WHERE id=$1 AND deleted_at IS NULL FOR UPDATE", [b.id]);
      await q("UPDATE users SET active=false, deleted_at=now() WHERE id=$1", [b.id]);
      await q("DELETE FROM sessions WHERE user_id=$1", [b.id]);
      await q("DELETE FROM user_branches WHERE user_id=$1", [b.id]);
      await audit("DELETE", "users", b.id, old.name, old, { active: false, deleted: true });
    }
    if (t === "user") {
      const k = b.id || id(),
        old = b.id
          ? await one(
              c,
              "SELECT id,name,email,role,active FROM users WHERE id=$1 AND deleted_at IS NULL FOR UPDATE",
              [k],
            )
          : null;
      if (k === u.id && (!b.active || b.role !== "ADM_MASTER"))
        throw fail("Você não pode remover o seu próprio acesso Master.");
      if (!b.id && !b.password) throw fail("Informe a senha inicial.");
      const passwordHash = b.password ? hash(b.password) : null;
      const n = await one(
        c,
        "INSERT INTO users(id,name,email,password_hash,role,active) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET name=$2,email=$3,password_hash=COALESCE($7,users.password_hash),role=$5,active=$6 RETURNING id,name,email,role,active",
        [
          k,
          b.name,
          b.email.toLowerCase(),
          passwordHash || "",
          b.role,
          b.active,
          passwordHash,
        ],
      );
      if (b.password || !b.active)
        await q("DELETE FROM sessions WHERE user_id=$1", [k]);
      if (b.role === "ADM_MASTER") {
        await q("DELETE FROM user_branches WHERE user_id=$1",[k]);
      } else if (b.branchIds !== undefined) {
        if (!b.branchIds.length) throw fail("Vincule o usuário a pelo menos uma filial.");
        if (new Set(b.branchIds).size !== b.branchIds.length) throw fail("Filiais duplicadas.");
        const validBranches = await q("SELECT id FROM branches WHERE active AND id=ANY($1::text[])",[b.branchIds]);
        if (validBranches.rows.length !== b.branchIds.length) throw fail("Selecione somente filiais ativas.");
        await q("DELETE FROM user_branches WHERE user_id=$1",[k]);
        for (const branchId of b.branchIds) await q("INSERT INTO user_branches(user_id,branch_id) VALUES($1,$2)",[k,branchId]);
      } else if (!b.id && b.role !== "ADM_MASTER") {
        throw fail("Vincule o novo usuário a pelo menos uma filial.");
      }
      await audit(old ? "UPDATE" : "CREATE", "users", k, b.name, old, {
        ...n,
        password_changed: !!b.password,
      });
    }
    await q("SELECT pg_notify('changes','{}')");
  });
  s.json({ ok: true });
});
app.use("/api", (_r, _s, n) => n(fail("Rota inexistente.", 404)));
if (prod || process.env.SERVE_DIST === "1") {
  app.use(express.static(resolve("dist")));
  app.get(/.*/, (_r, s) => s.sendFile(resolve("dist/index.html")));
}
app.use((e, _r, s, _n) => {
  const msg =
    e instanceof z.ZodError
      ? e.issues.map((x) => x.message).join(" • ")
      : e.code === "23505"
        ? "Já existe um registro com esse identificador."
        : e.code === "23503"
          ? "Este registro está vinculado a outros dados."
          : e.status
            ? e.message
            : "Não foi possível concluir a operação.";
  if (!e.status && !e.code && !(e instanceof z.ZodError)) console.error(e);
  s.status(
    e.status ||
      (e instanceof z.ZodError ? 400 : e.code?.startsWith("23") ? 409 : 500),
  ).json({ error: msg });
});
app.listen(Number(process.env.PORT || 3001), "0.0.0.0", () =>
  console.log("API de Controle de Compras pronta"),
);
