import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
let proc, base, master, admin, operator, buyer;
async function call(route, { cookie, body, branchId } = {}) {
  const r = await fetch(`${base}/${route}`, {
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(branchId ? { "X-Branch-ID": branchId } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined
      ? {}
      : { method: "POST", body: JSON.stringify(body) }),
  });
  return {
    status: r.status,
    body: await r.json(),
    cookie: r.headers.get("set-cookie")?.split(";")[0],
  };
}
const command = (cookie, type, data, operationId = randomUUID(), branchId) =>
  call(`commands/${type}`, { cookie, body: { operationId, data }, branchId });
const state = async (cookie, branchId) => (await call("state", { cookie, branchId })).body;
before(async () => {
  const url = process.env.TEST_DATABASE_URL || "";
  if (url) {
    process.env.DATABASE_URL = url;
    const { migrate, db } = await import("../server/db.mjs");
    const { seed } = await import("../server/seed.mjs");
    await migrate();
    assert.equal(
      (await db.query("SELECT count(*)::int n FROM users")).rows[0].n,
      0,
      "TEST_DATABASE_URL deve apontar para um banco descartável vazio",
    );
    await seed("Nordeschina2026!");
    await db.end();
  }
  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  base = `http://127.0.0.1:${port}/api`;
  proc = spawn(process.execPath, ["server/app.mjs"], {
    env: {
      ...process.env,
      NODE_ENV: "test",
      DATABASE_URL: url,
      DEMO_DB: "memory://",
      PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  proc.stderr.on("data", (x) => (logs += x));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Servidor não subiu: ${logs}`)),
      15000,
    );
    proc.stdout.on("data", (x) => {
      if (String(x).includes("pronta")) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.on("exit", () => {
      clearTimeout(timer);
      reject(new Error(logs));
    });
  });
  [master, admin, operator, buyer] = await Promise.all(
    ["master", "admin", "operador", "comprador"].map(async (name) => {
      const r = await call("login", {
        body: {
          email: `${name}@nordeschina.demo`,
          password: "Nordeschina2026!",
        },
      });
      assert.equal(r.status, 200);
      return r.cookie;
    }),
  );
});
after(() => proc?.kill());
test("sessão, seed e controle de acesso no servidor", async () => {
  assert.equal((await call("state")).status, 401);
  const m = await state(master);
  assert.equal(m.users.length, 4);
  assert.equal(m.items.length, 20);
  assert.equal(m.locations.length, 5);
  assert.ok(m.history.length > 40);
  const o = await state(operator);
  assert.deepEqual(o.audit, []);
  assert.deepEqual(o.history, []);
  assert.equal(
    (
      await command(buyer, "deduct", {
        itemId: "i0",
        quantity: 1,
        notes: "Teste",
      })
    ).status,
    403,
  );
  assert.equal((await command(admin, "user", {})).status, 403);
});
test("contagem física, fila idempotente e evento SSE", async () => {
  const ac = new AbortController();
  const r = await fetch(`${base}/events`, {
    headers: { cookie: buyer },
    signal: ac.signal,
  });
  const reader = r.body.getReader();
  try {
    await reader.read();
    const operationId = randomUUID();
    const data = {
      itemId: "i5",
      remaining: 2.125,
      urgent: true,
      notes: "Conferência",
    };
    assert.equal(
      (await command(operator, "request", data, operationId)).status,
      200,
    );
    assert.match(
      Buffer.from((await reader.read()).value).toString(),
      /event: change/,
    );
    assert.equal(
      (await command(operator, "request", data, operationId)).status,
      200,
    );
    const s = await state(buyer);
    assert.equal(s.requests.filter((r) => r.item_id === "i5").length, 1);
    assert.equal(
      Number(s.items.find((i) => i.id === "i5").current_stock),
      2.125,
    );
    assert.equal(
      Number(s.requests.find((r) => r.item_id === "i5").suggested_qty),
      197.875,
    );
    const countMovement = (await state(master)).movements.find(movement => movement.item_id === "i5" && movement.movement_type === "STOCK_COUNT");
    assert.ok(countMovement);
    assert.equal(Number(countMovement.stock_after), 2.125);
    assert.equal(countMovement.reason, "Conferência");
  } finally {
    ac.abort();
  }
});
test("reserva exclusiva, checkout em centavos e atualização atômica", async () => {
  const s = await state(buyer);
  const r = s.requests.find((r) => r.item_id === "i5");
  assert.equal(
    (await command(buyer, "claim", { id: r.id, claimed: true })).status,
    200,
  );
  assert.equal(
    (await command(admin, "claim", { id: r.id, claimed: true })).status,
    409,
  );
  const line = {
    requestId: r.id,
    quantity: 1.5,
    unitPrice: 667,
    total: 1000,
    priceBasis: "total",
  };
  const invalid = {
    locationId: "l0",
    lines: [line],
    discount: 1001,
    fee: 0,
    updateStock: true,
  };
  assert.equal((await command(buyer, "purchase", invalid)).status, 400);
  const body = { ...invalid, discount: 10, fee: 5 };
  const key = randomUUID();
  assert.equal((await command(buyer, "purchase", body, key)).status, 200);
  assert.equal((await command(buyer, "purchase", body, key)).status, 200);
  const v = await state(buyer);
  assert.equal(v.requests.find((x) => x.id === r.id).status, "BOUGHT");
  assert.equal(Number(v.items.find((i) => i.id === "i5").current_stock), 3.625);
  assert.equal(v.purchases[0].total_cents, 995);
  assert.equal(v.history[0].unit_price_cents, 667);
  const purchaseMovement = (await state(master)).movements.find(movement => movement.item_id === "i5" && movement.movement_type === "PURCHASE_IN");
  assert.ok(purchaseMovement);
  assert.equal(Number(purchaseMovement.quantity), 1.5);
  assert.equal(Number(purchaseMovement.stock_before), 2.125);
  assert.equal(Number(purchaseMovement.stock_after), 3.625);
  assert.equal((await command(buyer, "purchase", body)).status, 409);
});
test("prévia Consumer, AUTO/MANUAL, duplicata e saldo insuficiente", async () => {
  const body = {
    channel: "iFood",
    externalId: "TESTE-001",
    lines: [{ code: "YAK-FRANGO", quantity: 2 }],
  };
  const preview = await call("preview-sale", { cookie: operator, body });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.length, 3);
  assert.equal(preview.body.find((x) => x.item.id === "i0").quantity, 0.36);
  assert.equal((await command(operator, "sale", body)).status, 200);
  assert.equal((await command(operator, "sale", body)).status, 409);
  assert.equal(
    (
      await command(operator, "deduct", {
        itemId: "i0",
        quantity: 100,
        notes: "Teste de saldo",
      })
    ).status,
    409,
  );
  const s = await state(master);
  assert.equal(Number(s.items.find((x) => x.id === "i0").current_stock), 3.14);
  assert.ok(s.audit.some((x) => x.action === "STOCK_DEDUCTION"));
  assert.ok(s.movements.some(movement => movement.item_id === "i0" && movement.movement_type === "SALE_DEDUCTION" && Number(movement.quantity) === -0.36));
});

test("configurações Master e segregação da auditoria", async () => {
  const data = { autoMinRequests: false, allowManualInSales: false };
  assert.equal((await command(admin, "settings", data)).status, 403);
  assert.equal((await command(master, "settings", data)).status, 200);
  assert.equal((await state(master)).settings.auto_min_requests, false);
  assert.ok(
    (await state(master)).audit.some(
      (x) => x.entity_type === "branch_settings",
    ),
  );
  assert.ok(
    !(await state(admin)).audit.some(
      (x) => x.entity_type === "branch_settings",
    ),
  );
  const r = await call("preview-sale", {
    cookie: operator,
    body: {
      channel: "MenuDino",
      externalId: "PREVIA-MANUAL",
      includeManual: true,
      lines: [{ code: "YAK-FRANGO", quantity: 1 }],
    },
  });
  assert.equal(r.status, 403);
});

test("cadastro exige aprovação Master e aplica as permissões do perfil escolhido", async () => {
  const email = "nova@nordeschina.demo",
    password = "SenhaExemplo123!";
  assert.equal(
    (
      await call("register", {
        body: { name: "Nova Operadora", email, password },
      })
    ).status,
    202,
  );
  assert.equal(
    (await call("login", { body: { email, password } })).status,
    401,
  );
  assert.deepEqual((await state(admin)).registrations, []);
  const registration = (await state(master)).registrations.find(
    (r) => r.email === email,
  );
  assert.equal(registration.status, "PENDING");
  assert.equal(registration.password_hash, undefined);
  const branchId = (await state(master)).active_branch.id;
  const data = { id: registration.id, decision: "approve", role: "OPERADOR", branchIds: [branchId] };
  assert.equal((await command(admin, "reviewRegistration", data)).status, 403);
  assert.equal(
    (
      await command(master, "reviewRegistration", {
        ...data,
        role: "ADM_MASTER",
      })
    ).status,
    400,
  );
  assert.equal((await command(master, "reviewRegistration", data)).status, 200);
  const result = await call("login", { body: { email, password } });
  assert.equal(result.status, 200);
  assert.equal(result.body.role, "OPERADOR");
  assert.equal(
    (await command(result.cookie, "reviewRegistration", data)).status,
    403,
  );
  assert.equal((await command(master, "reviewRegistration", data)).status, 409);
  const rejected = "recusada@nordeschina.demo";
  assert.equal(
    (
      await call("register", {
        body: { name: "Cadastro Recusado", email: rejected, password },
      })
    ).status,
    202,
  );
  const pending = (await state(master)).registrations.find(
    (r) => r.email === rejected,
  );
  assert.equal(
    (
      await command(master, "reviewRegistration", {
        id: pending.id,
        decision: "reject",
      })
    ).status,
    200,
  );
  assert.equal(
    (await call("login", { body: { email: rejected, password } })).status,
    401,
  );
});

test("exclusão e novo pedido mantêm o histórico aprovado e notificam o Master", async () => {
  const email = `exclusao-${randomUUID()}@example.com`;
  const branchId = (await state(master)).active_branch.id;
  const originalPassword = "SenhaMuitoSegura123!";
  assert.equal((await call("register", {
    body: { name: "Conta removível", email, password: originalPassword },
  })).status, 202);
  const firstRequest = (await state(master)).registrations.find(registration => registration.email === email && registration.status === "PENDING");
  assert.ok(firstRequest);
  assert.equal((await command(master, "reviewRegistration", {
    id: firstRequest.id,
    decision: "approve",
    role: "OPERADOR",
    branchIds: [branchId],
  })).status, 200);
  const target = (await state(master)).users.find((u) => u.email === email);
  assert.ok(target);
  const login = await call("login", { body: { email, password: "SenhaMuitoSegura123!" } });
  assert.equal(login.status, 200);
  assert.equal((await command(operator, "deleteUser", { id: target.id })).status, 403);
  assert.equal((await command(master, "deleteUser", { id: (await state(master)).user.id })).status, 400);
  assert.equal((await command(master, "deleteUser", { id: target.id })).status, 200);
  assert.equal((await call("state", { cookie: login.cookie })).status, 401);
  assert.equal((await call("login", { body: { email, password: "SenhaMuitoSegura123!" } })).status, 401);
  const updated = await state(master);
  assert.equal(updated.users.some((u) => u.id === target.id), false);
  assert.ok(updated.audit.some((a) => a.entity_id === target.id && a.action === "DELETE"));
  assert.equal((await command(master, "user", { id: target.id, name: "Reativação", email, role: "OPERADOR", active: true })).status, 404);

  const controller = new AbortController();
  const eventStream = await fetch(`${base}/events`, { headers: { cookie: master }, signal: controller.signal });
  const reader = eventStream.body.getReader();
  try {
    assert.match(Buffer.from((await reader.read()).value).toString(), /event: change/);
    const reapplyPassword = "NovaSenhaDoAcesso123!";
    assert.equal((await call("register", {
      body: { name: "Conta removível", email, password: reapplyPassword },
    })).status, 202);

    let timer;
    const event = await Promise.race([
      reader.read(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("SSE não notificou o ADM Master sobre a nova solicitação")), 5000); }),
    ]).finally(() => clearTimeout(timer));
    assert.match(Buffer.from(event.value).toString(), /event: change/);

    const registrationHistory = (await state(master)).registrations.filter(registration => registration.email === email);
    const pending = registrationHistory.find(registration => registration.status === "PENDING");
    assert.ok(pending, "a solicitação precisa aparecer na tela de aprovação do Master");
    assert.equal(registrationHistory.filter(registration => registration.status === "APPROVED").length, 1, "a aprovação anterior continua preservada como histórico");
    assert.equal(registrationHistory.filter(registration => registration.status === "PENDING").length, 1, "o pedido novo precisa ter linha pendente própria");
    assert.equal((await command(master, "reviewRegistration", {
      id: pending.id,
      decision: "approve",
      role: "OPERADOR",
      branchIds: [branchId],
    })).status, 200);
    assert.equal((await call("login", { body: { email, password: "SenhaMuitoSegura123!" } })).status, 401);
    const restoredLogin = await call("login", { body: { email, password: reapplyPassword } });
    assert.equal(restoredLogin.status, 200);
    assert.equal((await state(master)).users.find(user => user.email === email).id, target.id, "a reaprovação restaura a conta e preserva a identidade histórica");

    const updatePassword = async password => command(master, "user", {
      id: target.id,
      name: "Conta removível",
      email,
      role: "OPERADOR",
      active: true,
      password,
      branchIds: [branchId],
    });
    const firstChangedPassword = "SenhaAtualizada123!";
    const secondChangedPassword = "SenhaAtualizada456!";
    assert.equal((await updatePassword(firstChangedPassword)).status, 200);
    assert.equal((await call("login", { body: { email, password: reapplyPassword } })).status, 401);
    assert.equal((await call("login", { body: { email, password: firstChangedPassword } })).status, 200);
    assert.equal((await updatePassword(secondChangedPassword)).status, 200);
    assert.equal((await call("login", { body: { email, password: firstChangedPassword } })).status, 401);
    assert.equal((await call("login", { body: { email, password: secondChangedPassword } })).status, 200);
  } finally {
    controller.abort();
  }
});

test("versão disponível do desktop é pública e ignora valores inválidos", async () => {
  const r = await call("desktop-version");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { version: null });
});

test("comparação de versões de desktop", async () => {
  const { newerVersion, shouldNotify } = await import("../desktop/update.cjs");
  assert.equal(newerVersion("1.10.0", "1.9.0"), true);
  assert.equal(newerVersion("2.0.0", "1.99.99"), true);
  assert.equal(newerVersion("1.0.0", "1.0.0"), false);
  assert.equal(newerVersion("0.9.0", "1.0.0"), false);
  assert.equal(newerVersion("1.0.1-beta", "1.0.0"), false);
  assert.equal(newerVersion("1.00.1", "1.0.0"), false);
  const previous = { version: "1.0.2", origin: "https://example.com", at: 1000 };
  assert.equal(shouldNotify("1.0.2", "1.0.2", previous.origin, null), false);
  assert.equal(shouldNotify("1.0.2", "1.0.1", previous.origin, previous, 2000), false);
  assert.equal(shouldNotify("1.0.3", "1.0.1", previous.origin, previous, 2000), true);
  assert.equal(shouldNotify("1.0.2", "1.0.1", previous.origin, previous, 86401000), true);
});

test("categorias personalizadas validam permissão e preservam itens vinculados", async () => {
  const name = `Categoria ${randomUUID()}`;
  assert.equal((await command(operator, "categoryCreate", { name })).status, 403);
  assert.equal((await command(admin, "categoryCreate", { name })).status, 200);
  assert.equal((await command(admin, "categoryCreate", { name: name.toLowerCase() })).status, 409);
  assert.ok((await state(master)).categories.includes(name));
  assert.equal((await command(admin, "item", { name: "Insumo especial", category: name, unit: "un", current: 5, stockReason: "Saldo inicial de teste", min: 0, ideal: 1, mode: "MANUAL", active: true })).status, 200);
  assert.equal((await command(master, "categoryDelete", { name })).status, 409);
  const item = (await state(master)).items.find((i) => i.name === "Insumo especial");
  assert.ok(item);
  assert.equal((await command(operator, "deduct", { itemId: item.id, quantity: 2, notes: "Saída direta" })).status, 200);
  assert.equal(Number((await state(master)).items.find((i) => i.id === item.id).current_stock), 3);
  assert.equal((await command(master, "deleteItem", { id: item.id })).status, 409, "o ledger impede apagar item com movimentações registradas");
  const afterDeduct = (await state(master)).items.find((i) => i.id === item.id);
  assert.equal((await command(master, "item", { id: item.id, version: afterDeduct.updated_at, name: afterDeduct.name, pdvCode: afterDeduct.pdv_code || "", category: "Mercearia", unit: afterDeduct.unit, current: Number(afterDeduct.current_stock), min: Number(afterDeduct.min_stock), ideal: Number(afterDeduct.ideal_stock), mode: afterDeduct.deduction_mode, active: afterDeduct.active })).status, 200);
  assert.equal((await command(master, "categoryDelete", { name })).status, 200);
  assert.equal((await state(master)).categories.includes(name), false);
});

test("locais aceitam tipo personalizado e coordenadas, rejeitando coordenadas incompletas", async () => {
  const name = `Fornecedor ${randomUUID()}`;
  const location = { name, type: "Feira local", neighborhood: "Recife", address: "Rua Exemplo", latitude: -8.05, longitude: -34.9, notes: "" };
  assert.equal((await command(buyer, "location", { ...location, longitude: null })).status, 400);
  assert.equal((await command(buyer, "location", location)).status, 200);
  const found = (await state(master)).locations.find((l) => l.name === name);
  assert.equal(found.type, location.type);
  assert.equal(found.address, location.address);
  assert.equal(found.latitude, location.latitude);
  assert.equal(found.longitude, location.longitude);
  assert.equal((await command(admin, "location", { id: found.id, name, type: location.type, neighborhood: location.neighborhood, notes: "Editado sem apagar coordenadas" })).status, 200);
  const updated = (await state(master)).locations.find((l) => l.id === found.id);
  assert.equal(updated.latitude, location.latitude);
  assert.equal(updated.address, location.address);
});

test("Consumer permite identificador opcional sem perder idempotência de operação", async () => {
  const itemName = `Ingrediente ${randomUUID()}`;
  const code = `PDV-${randomUUID()}`;
  assert.equal((await command(master, "item", { name: itemName, category: "Mercearia", unit: "un", current: 5, stockReason: "Saldo inicial de teste", min: 0, ideal: 1, mode: "AUTO", active: true })).status, 200);
  const item = (await state(master)).items.find((i) => i.name === itemName);
  assert.equal((await command(master, "recipe", { name: "Ficha teste", code, items: [{ itemId: item.id, quantity: 1 }] })).status, 200);
  const body = { channel: "Consumer", lines: [{ code, quantity: 1 }] };
  assert.equal((await call("preview-sale", { cookie: operator, body })).status, 200);
  const op = randomUUID();
  assert.equal((await command(operator, "sale", body, op)).status, 200);
  assert.equal((await command(operator, "sale", body, op)).status, 200);
  assert.equal(Number((await state(master)).items.find((i) => i.id === item.id).current_stock), 4);
});

test("painel de segurança é restrito ao Master e registra acessos sem senhas ou e-mails de falha", async () => {
  assert.equal((await call("security")).status, 401);
  assert.equal((await call("security", { cookie: admin })).status, 403);
  assert.equal((await call("login", { body: { email: "nao-existe@example.com", password: "senha-invalida" } })).status, 401);
  const response = await call("security", { cookie: master });
  assert.equal(response.status, 200);
  assert.ok(response.body.summary.failed_logins >= 1);
  assert.ok(response.body.events.some((e) => e.kind === "LOGIN_FAILURE"));
  assert.equal(JSON.stringify(response.body).includes("senha-invalida"), false);
  assert.equal(JSON.stringify(response.body).includes("nao-existe@example.com"), false);
});

test("compra parcial atualiza somente insumos confirmados", async () => {
  const make = async (name) => {
    assert.equal((await command(master, "item", { name, category: "Mercearia", unit: "un", current: 2, stockReason: "Saldo inicial de teste", min: 0, ideal: 3, mode: "MANUAL", active: true })).status, 200);
    const item = (await state(master)).items.find((i) => i.name === name);
    assert.equal((await command(operator, "request", { itemId: item.id, urgent: false, notes: "Compra parcial" })).status, 200);
    const request = (await state(master)).requests.find((r) => r.item_id === item.id && r.status === "PENDING");
    return { item, request };
  };
  const first = await make(`Comprado ${randomUUID()}`), second = await make(`Pendente ${randomUUID()}`);
  const location = (await state(master)).locations[0];
  const purchase = { locationId: location.id, discount: 0, fee: 0, updateStock: true, lines: [{ requestId: first.request.id, quantity: 3, unitPrice: 100, total: 300, priceBasis: "unit" }] };
  assert.equal((await command(buyer, "purchase", purchase)).status, 200);
  const result = await state(master);
  assert.equal(Number(result.items.find((i) => i.id === first.item.id).current_stock), 5);
  assert.equal(Number(result.items.find((i) => i.id === second.item.id).current_stock), 2);
  assert.equal(result.requests.find((r) => r.id === first.request.id).status, "BOUGHT");
  assert.equal(result.requests.find((r) => r.id === second.request.id).status, "PENDING");
});

test("importação de estoque cria e soma por vínculo, é transacional e idempotente", async () => {
  const code = `COD-${randomUUID()}`;
  const name = `Item importado ${randomUUID()}`;
  const create = { itemId: null, name, pdvCode: code, quantity: 3, unit: "kg", category: "Mercearia" };
  assert.equal((await command(operator, "importStock", { rows: [create] })).status, 403);
  const operationId = randomUUID();
  assert.equal((await command(master, "importStock", { rows: [create] }, operationId)).status, 200);
  assert.equal((await command(master, "importStock", { rows: [create] }, operationId)).status, 200);
  let item = (await state(master)).items.find((i) => i.pdv_code === code);
  assert.ok(item);
  assert.equal(Number(item.current_stock), 3);
  const increment = { ...create, itemId: item.id, quantity: 2 };
  assert.equal((await command(admin, "importStock", { rows: [increment] })).status, 200);
  item = (await state(master)).items.find((i) => i.pdv_code === code);
  assert.equal(Number(item.current_stock), 5);
  assert.equal((await command(admin, "importStock", { rows: [increment, { ...increment, unit: "un", pdvCode: "" }] })).status, 400);
  assert.equal((await command(admin, "importStock", { rows: [{ ...increment, unit: "un" }] })).status, 409);
  assert.equal((await command(admin, "importStock", { rows: [{ ...create, name: "Código duplicado" }] })).status, 409);
  const importedState = await state(master);
  assert.equal(Number(importedState.items.find((i) => i.id === item.id).current_stock), 5);
  const movements = importedState.movements.filter(movement => movement.item_id === item.id);
  assert.equal(movements.length, 2);
  assert.ok(movements.every(movement => movement.movement_type === "IMPORT_IN"));
  assert.equal(movements.reduce((sum, movement) => sum + Number(movement.quantity), 0), 5);
});

test("lote com vários canais registra apenas uma baixa e bloqueia repetição em canal sobreposto", async () => {
  const itemName = `Ingrediente multicanal ${randomUUID()}`;
  const code = `MULTI-${randomUUID()}`;
  assert.equal((await command(master, "item", { name: itemName, category: "Mercearia", unit: "un", current: 8, stockReason: "Saldo inicial de teste", min: 0, ideal: 1, mode: "AUTO", active: true })).status, 200);
  const item = (await state(master)).items.find((i) => i.name === itemName);
  assert.equal((await command(master, "recipe", { name: "Ficha múltiplos canais", code, items: [{ itemId: item.id, quantity: 1 }] })).status, 200);
  const externalId = `PEDIDO-${randomUUID()}`;
  const sale = { channel: "Consumer", channels: ["Consumer", "iFood"], externalId, lines: [{ code, quantity: 2 }] };
  assert.equal((await command(operator, "sale", sale)).status, 200);
  assert.equal(Number((await state(master)).items.find((i) => i.id === item.id).current_stock), 6);
  assert.equal((await command(operator, "sale", { ...sale, channel: "iFood", channels: ["iFood"] })).status, 409);
  assert.equal(Number((await state(master)).items.find((i) => i.id === item.id).current_stock), 6);
});

test("comprador pode solicitar insumo cadastrado, mas não alterar saldo por contagem", async () => {
  const name = `Item do comprador ${randomUUID()}`;
  assert.equal((await command(master, "item", { name, category: "Mercearia", unit: "un", current: 5, stockReason: "Saldo inicial de teste", min: 0, ideal: 10, mode: "MANUAL", active: true })).status, 200);
  const item = (await state(master)).items.find((i) => i.name === name);
  assert.equal((await command(buyer, "request", { itemId: item.id, urgent: false, notes: "Compra" })).status, 200);
  assert.equal((await command(buyer, "request", { itemId: item.id, remaining: 1, urgent: false, notes: "Não permitido" })).status, 403);
  assert.equal(Number((await state(master)).items.find((i) => i.id === item.id).current_stock), 5);
});

test("catálogo controla permissões, preços, opções e exclusão lógica", async () => {
  const suffix = randomUUID();
  const product = { name: `Produto ${suffix}`, code: `P-${suffix}`, price: 1590, kind: "PRODUCT", options: [] };
  assert.equal((await command(operator, "catalogProduct", product)).status, 403);
  assert.equal((await command(admin, "catalogProduct", product)).status, 200);
  const saved = (await state(master)).catalog.find(p => p.pdv_code === product.code);
  assert.equal(saved.price_cents, 1590);
  const combo = { name: `Combo ${suffix}`, code: `C-${suffix}`, price: 1, kind: "COMBO", options: [{ productId: saved.id, price: 1290 }] };
  assert.equal((await command(admin, "catalogProduct", combo)).status, 200);
  const storedCombo = (await state(admin)).catalog.find(p => p.pdv_code === combo.code);
  assert.equal(storedCombo.options[0].product_id, saved.id);
  assert.equal(storedCombo.options[0].price_cents, 1290);
  assert.equal((await command(admin, "catalogArchive", { id: saved.id })).status, 409);
  assert.equal((await command(admin, "catalogProduct", { ...combo, id: storedCombo.id, options: [] })).status, 200);
  assert.equal((await command(admin, "catalogProduct", { ...product, id: saved.id, price: 1990 })).status, 200);
  assert.equal((await state(admin)).catalog.find(p => p.id === saved.id).price_cents, 1990);
  assert.equal((await command(admin, "catalogArchive", { id: saved.id })).status, 200);
  assert.equal((await state(admin)).catalog.some(p => p.id === saved.id), false);
  assert.equal((await command(admin, "catalogProduct", { ...product, id: saved.id })).status, 409);
});

test("ficha pendente não baixa estoque até ser revisada", async () => {
  const code = `REV-${randomUUID()}`;
  const item = (await state(master)).items.find(i => i.active && i.deduction_mode === "AUTO" && Number(i.current_stock) >= 1);
  assert.ok(item);
  assert.equal((await command(master, "recipe", { name: "Revisão", code, reviewed: false, items: [{ itemId: item.id, quantity: 1 }] })).status, 200);
  const recipe = (await state(master)).recipes.find(r => r.consumer_code === code);
  const body = { channel: "Consumer", externalId: randomUUID(), lines: [{ code, quantity: 1 }] };
  assert.equal((await call("preview-sale", { cookie: operator, body })).status, 409);
  assert.equal((await command(master, "recipe", { id: recipe.id, name: "Revisão", code, items: [{ itemId: item.id, quantity: 1 }] })).status, 200);
  assert.equal((await call("preview-sale", { cookie: operator, body })).status, 409);
  assert.equal((await command(master, "recipe", { id: recipe.id, name: "Revisão", code, reviewed: true, items: [{ itemId: item.id, quantity: 1 }] })).status, 200);
  assert.equal((await call("preview-sale", { cookie: operator, body })).status, 200);
});

test("código do catálogo acompanha ficha e exclusão impede baixa", async () => {
  const suffix = randomUUID(); const code = `L-${suffix}`; const nextCode = `N-${suffix}`;
  const item = (await state(master)).items.find(i => i.active && i.deduction_mode === "AUTO" && Number(i.current_stock) >= 1);
  const product = { name: "Vínculo", code, price: null, kind: "PRODUCT", options: [] };
  assert.equal((await command(master, "catalogProduct", product)).status, 200);
  assert.equal((await command(master, "recipe", {name:"Vínculo",code,items:[{itemId:item.id,quantity:1}]})).status, 200);
  const p = (await state(master)).catalog.find(p => p.pdv_code === code);
  assert.equal((await command(master, "catalogProduct", {...product,id:p.id,code:nextCode})).status, 200);
  assert.ok((await state(master)).recipes.find(r => r.consumer_code === nextCode));
  assert.equal((await command(master, "catalogArchive", {id:p.id})).status, 200);
  assert.equal((await state(master)).recipes.some(r => r.consumer_code === nextCode), false);
  assert.equal((await call("preview-sale", {cookie:operator,body:{channel:"Consumer",lines:[{code:nextCode,quantity:1}]}})).status,409);
});

test("baixa manual altera saldo uma vez, impede saldo negativo e registra auditoria", async () => {
  const name = `Baixa ${randomUUID()}`;
  assert.equal((await command(master, "item", {name,category:"Mercearia",unit:"kg",current:5,stockReason:"Saldo inicial de teste",min:0,ideal:5,mode:"MANUAL",active:true})).status,200);
  const item = (await state(master)).items.find(i => i.name === name);
  const longReason = `Consumo interno ${"x".repeat(200)}`;
  const op = randomUUID(), payload = {itemId:item.id,quantity:1.25,notes:longReason};
  assert.equal((await command(operator,"deduct",{...payload,quantity:0})).status,400);
  assert.equal((await command(operator,"deduct",{...payload,quantity:0.0015})).status,400);
  assert.equal((await command(operator,"deduct",{...payload,notes:"   "})).status,400);
  assert.equal((await command(operator,"deduct",payload,op)).status,200);
  assert.equal((await command(operator,"deduct",payload,op)).status,200);
  assert.equal(Number((await state(master)).items.find(i=>i.id===item.id).current_stock),3.75);
  const underflow = await command(operator,"deduct",{...payload,quantity:4});
  assert.equal(underflow.status,409);
  assert.match(underflow.body.error,/Disponível: 3,75 kg; solicitado: 4 kg/);
  const after = await state(master);
  assert.equal(Number(after.items.find(i=>i.id===item.id).current_stock),3.75);
  assert.equal(after.audit.filter(a=>a.entity_id===item.id && a.action==="STOCK_DEDUCTION").length,1);
  const itemMovements = after.movements.filter(m => m.item_id === item.id);
  assert.equal(itemMovements.length,2);
  const manual = itemMovements.find(m => m.movement_type === "MANUAL_DEDUCTION");
  assert.ok(manual);
  assert.equal(Number(manual.quantity),-1.25);
  assert.equal(Number(manual.stock_before),5);
  assert.equal(Number(manual.stock_after),3.75);
  assert.equal(manual.reason,longReason);
  assert.equal(itemMovements.filter(m => m.movement_type === "INITIAL").length,1);
});

test("baixas concorrentes serializam o saldo e somente uma pode consumir o último estoque", async () => {
  const name = `Corrida de baixa ${randomUUID()}`;
  assert.equal((await command(master,"item",{name,category:"Mercearia",unit:"un",current:1.25,stockReason:"Saldo inicial concorrente",min:0,ideal:2,mode:"MANUAL",active:true})).status,200);
  const item=(await state(master)).items.find(row=>row.name===name);
  const payload={itemId:item.id,quantity:0.75,notes:"Consumo simultâneo"};
  const outcomes=await Promise.all([
    command(operator,"deduct",payload,randomUUID()),
    command(operator,"deduct",payload,randomUUID()),
  ]);
  assert.deepEqual(outcomes.map(result=>result.status).sort(),[200,409]);
  const after=await state(master);
  assert.equal(Number(after.items.find(row=>row.id===item.id).current_stock),0.5);
  const movements=after.movements.filter(row=>row.item_id===item.id);
  assert.equal(movements.length,2);
  assert.equal(movements.filter(row=>row.movement_type==="MANUAL_DEDUCTION").length,1);
  assert.equal(Number(movements.find(row=>row.movement_type==="MANUAL_DEDUCTION").stock_after),0.5);
});

test("saldo inicial e ajustes manuais exigem justificativa e entram no livro de movimentos", async () => {
  const name = `Ajuste rastreável ${randomUUID()}`;
  const itemDraft = { name, category: "Mercearia", unit: "kg", current: 2, min: 0, ideal: 5, mode: "MANUAL", active: true };
  assert.equal((await command(master, "item", itemDraft)).status, 400);
  assert.equal((await command(master, "item", { ...itemDraft, stockReason: "Saldo de abertura conferido" })).status, 200);
  let item = (await state(master)).items.find(row => row.name === name);
  assert.ok(item);
  const edit = { id: item.id, version: item.updated_at, name, category: item.category, unit: item.unit, current: 3, min: 0, ideal: 5, mode: item.deduction_mode, active: true };
  const { version: _ignoredVersion, ...withoutVersion } = edit;
  assert.equal((await command(master, "item", withoutVersion)).status, 400, "edições sem versão não podem sobrescrever saldo concorrente");
  assert.equal((await command(master, "item", edit)).status, 400);
  assert.equal(Number((await state(master)).items.find(row => row.id === item.id).current_stock), 2);
  assert.equal((await command(master, "item", { ...edit, stockReason: "Correção após contagem física" })).status, 200);
  assert.equal((await command(master, "item", { ...edit, current: 4, stockReason: "Atualização com saldo antigo" })).status, 409, "versão antiga não pode substituir saldo mais recente");
  const updated = await state(master);
  item = updated.items.find(row => row.id === item.id);
  assert.equal(Number(item.current_stock), 3);
  const movements = updated.movements.filter(row => row.item_id === item.id);
  assert.equal(movements.length, 2);
  assert.ok(movements.some(row => row.movement_type === "INITIAL" && row.reason === "Saldo de abertura conferido"));
  assert.ok(movements.some(row => row.movement_type === "MANUAL_ADJUSTMENT" && Number(row.quantity) === 1 && row.reason === "Correção após contagem física"));
});

test("venda com ficha sem insumos elegíveis falha e não registra lote", async () => {
  const name = `Manual ${randomUUID()}`, code = `MAN-${randomUUID()}`;
  assert.equal((await command(master,"item",{name,category:"Mercearia",unit:"un",current:5,stockReason:"Saldo inicial de teste",min:0,ideal:5,mode:"MANUAL",active:true})).status,200);
  const item=(await state(master)).items.find(i=>i.name===name);
  assert.equal((await command(master,"recipe",{name,code,items:[{itemId:item.id,quantity:1}]})).status,200);
  const body={channel:"Consumer",externalId:randomUUID(),lines:[{code,quantity:1}]};
  assert.equal((await call("preview-sale",{cookie:operator,body})).status,409);
  assert.equal((await command(operator,"sale",body)).status,409);
  assert.equal(Number((await state(master)).items.find(i=>i.id===item.id).current_stock),5);
});

test("baixa por ficha com inclusão manual confirmada desconta uma vez", async () => {
  const name = `Venda manual ${randomUUID()}`, code = `VM-${randomUUID()}`;
  assert.equal((await command(master,"settings",{autoMinRequests:false,allowManualInSales:true})).status,200);
  assert.equal((await command(master,"item",{name,category:"Mercearia",unit:"un",current:10,stockReason:"Saldo inicial de teste",min:0,ideal:10,mode:"MANUAL",active:true})).status,200);
  const item=(await state(master)).items.find(i=>i.name===name);
  assert.equal((await command(master,"recipe",{name,code,items:[{itemId:item.id,quantity:2}]})).status,200);
  const body={channel:"Consumer",externalId:randomUUID(),includeManual:true,lines:[{code,quantity:2}]};
  const preview=await call("preview-sale",{cookie:operator,body});
  assert.equal(preview.status,200); assert.equal(preview.body[0].quantity,4);
  assert.equal((await command(operator,"sale",body)).status,200);
  assert.equal((await command(operator,"sale",body)).status,409);
  assert.equal(Number((await state(master)).items.find(i=>i.id===item.id).current_stock),6);
});

test("nutricionista gerencia fichas e custos, sem permissões de estoque ou catálogo", async () => {
  const email = `nutri-${randomUUID()}@example.com`, password = "SenhaSegura123!";
  const branchId = (await state(master)).active_branch.id;
  assert.equal((await command(master, "user", { name: "Nutricionista", email, role: "NUTRICIONISTA", active: true, password, branchIds: [branchId] })).status, 200);
  const login = await call("login", {body:{email,password}}); assert.equal(login.status,200);
  const nutri = login.cookie, initial = await state(nutri);
  const item = initial.items.find(i => i.active); assert.ok(item);
  assert.equal(Object.hasOwn(item,"current_stock"),false); assert.deepEqual(initial.requests,[]);
  assert.ok(initial.catalog.every(product => product.kind==="PRODUCT" && product.price_cents===null));
  const code = `NUT-${randomUUID()}`;
  assert.equal((await command(nutri,"recipe",{name:"Prato nutricional",code,additionalCostCents:500,yieldQuantity:1,salePriceCents:3990,items:[{itemId:item.id,quantity:1,costCents:35}]})).status,200);
  const recipe=(await state(nutri)).recipes.find(r=>r.consumer_code===code); assert.equal(recipe.items[0].cost_cents,35); assert.equal(recipe.additional_cost_cents,500); assert.equal(Number(recipe.yield_quantity),1); assert.equal(recipe.sale_price_cents,3990);
  assert.equal((await command(nutri,"recipe",{id:recipe.id,name:"Prato nutricional",code,additionalCostCents:null,yieldQuantity:null,salePriceCents:null,items:[{itemId:item.id,quantity:1,costCents:null}]})).status,200);
  const updated=(await state(nutri)).recipes.find(r=>r.id===recipe.id); assert.equal(updated.items[0].cost_cents,null); assert.equal(updated.additional_cost_cents,null); assert.equal(updated.yield_quantity,null); assert.equal(updated.sale_price_cents,null);
  assert.equal((await command(nutri,"deduct",{itemId:item.id,quantity:1,notes:"não permitido"})).status,403);
  assert.equal((await command(nutri,"catalogProduct",{name:"Produto",code:"NUT-P",price:100,kind:"PRODUCT",options:[]})).status,403);
  assert.equal((await command(nutri,"request",{itemId:item.id,urgent:false,notes:""})).status,403);
  assert.equal((await command(nutri,"recipeArchive",{id:recipe.id})).status,200);
  assert.ok((await state(master)).audit.some(a=>a.user_role==="NUTRICIONISTA" && a.entity_id===recipe.id));
});

test("compras em kg/L convertem saldo para g/ml e guardam preço e unidade da embalagem", async () => {
  const make = async (name, unit) => {
    assert.equal((await command(master, "item", { name, category: "Mercearia", unit, current: 0, min: 0, ideal: 1, mode: "AUTO", active: true })).status, 200);
    const item = (await state(master)).items.find(i => i.name === name);
    assert.equal((await command(operator, "request", { itemId: item.id, urgent: false, notes: "Teste de conversão" })).status, 200);
    const request = (await state(master)).requests.find(r => r.item_id === item.id && r.status === "PENDING");
    return {item,request};
  };
  const mass = await make(`Ingrediente em gramas ${randomUUID()}`, "g");
  const volume = await make(`Ingrediente em ml ${randomUUID()}`, "ml");
  const location=(await state(master)).locations[0];
  const lines=[
    {requestId:mass.request.id,quantity:2,unit:"kg",unitPrice:1000,total:2000,priceBasis:"unit"},
    {requestId:volume.request.id,quantity:1.5,unit:"L",unitPrice:2500,total:3750,priceBasis:"unit"},
  ];
  assert.equal((await command(buyer,"purchase",{locationId:location.id,discount:0,fee:0,updateStock:true,lines:[{...lines[0],unit:"L"}]})).status,400);
  assert.equal((await command(buyer,"purchase",{locationId:location.id,discount:0,fee:0,updateStock:true,lines})).status,200);
  const after=await state(master);
  assert.equal(Number(after.items.find(i=>i.id===mass.item.id).current_stock),2000);
  assert.equal(Number(after.items.find(i=>i.id===volume.item.id).current_stock),1500);
  const massPrice=after.history.find(p=>p.item_id===mass.item.id), volumePrice=after.history.find(p=>p.item_id===volume.item.id);
  assert.equal(massPrice.unit,"kg"); assert.equal(Number(massPrice.quantity),2); assert.equal(massPrice.unit_price_cents,1000);
  assert.equal(volumePrice.unit,"L"); assert.equal(Number(volumePrice.quantity),1.5); assert.equal(volumePrice.unit_price_cents,2500);
  const fine=await make(`Ingrediente com unidade base kg ${randomUUID()}`,"kg");
  const tooFine={requestId:fine.request.id,quantity:0.001,unit:"g",unitPrice:1000,total:1,priceBasis:"unit"};
  assert.equal((await command(buyer,"purchase",{locationId:location.id,discount:0,fee:0,updateStock:true,lines:[tooFine]})).status,400);
  assert.equal((await command(buyer,"purchase",{locationId:location.id,discount:0,fee:0,updateStock:true,lines:[{...tooFine,quantity:1,total:1000}]})).status,200);
  assert.equal(Number((await state(master)).items.find(i=>i.id===fine.item.id).current_stock),0.001);
});


test("filiais isolam dados, exigem vínculo e permitem troca controlada", async () => {
  const primary = (await state(master)).active_branch.id;
  const before = await state(master, primary);
  assert.ok(before.items.length >= 20);
  assert.ok(before.items.some(item => item.id === "i0"));
  const primaryRecipeIds = before.recipes.map(recipe => recipe.id).sort();
  assert.ok(primaryRecipeIds.length > 0, "as fichas existentes precisam continuar visíveis na matriz");
  const created = await command(master, "branchCreate", {
    name: "Filial de Teste",
    kind: "FILIAL",
    address: "Recife",
    logoUrl: "",
    brandColor: "#336699",
  }, randomUUID(), primary);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const branches = (await state(master, primary)).branches;
  const target = branches.find(branch => branch.name === "Filial de Teste");
  assert.ok(target);
  const scopedBranchState = await state(operator, primary);
  assert.deepEqual(scopedBranchState.branches.map(branch => branch.id), [primary], "o acesso de leitura só lista filiais vinculadas à conta");
  assert.equal((await command(admin, "branchCreate", { name: "Admin sem autoridade", kind: "FILIAL", address: "", logoUrl: "", brandColor: "#336699" }, randomUUID(), primary)).status, 403, "visibilidade de leitura não concede gestão de filiais");
  const emptyBranch = await state(master, target.id);
  assert.equal(emptyBranch.items.length, 0);
  assert.equal(emptyBranch.locations.length, 0);
  assert.equal(emptyBranch.recipes.length, 0);
  assert.equal(emptyBranch.requests.length, 0);
  assert.equal(emptyBranch.history.length, 0);
  assert.equal(emptyBranch.purchases.length, 0);
  assert.deepEqual((await state(master, primary)).recipes.map(recipe => recipe.id).sort(), primaryRecipeIds, "criar filial adicional não apaga nem oculta as fichas da matriz");
  assert.equal((await state(operator, target.id)).branch_required, true, "sem membership não pode selecionar filial alheia");

  const masterState = await state(master, primary);
  const adminUser = masterState.users.find(user => user.id === "admin");
  assert.ok(adminUser);
  assert.equal((await command(master, "user", {
    id: adminUser.id,
    name: adminUser.name,
    email: adminUser.email,
    role: "ADM",
    active: true,
    branchIds: [primary, target.id],
  })).status, 200);
  assert.ok((await state(master, primary)).audit.some(entry => entry.entity_type === "users" && entry.entity_id === adminUser.id && entry.branch_id === null), "auditoria global do Master permanece visível sem ser vinculada a uma filial");
  assert.equal((await command(master, "user", {
    id: adminUser.id,
    name: adminUser.name,
    email: adminUser.email,
    role: "ADM",
    active: true,
    branchIds: [primary, target.id],
  }, randomUUID(), primary)).status, 200);

  const item = {
    name: "Insumo exclusivo filial B",
    category: "Mercearia",
    unit: "kg",
    current: 7,
    stockReason: "Saldo inicial de teste",
    min: 1,
    ideal: 10,
    mode: "AUTO",
    active: true,
  };
  assert.equal((await command(admin, "item", item, randomUUID(), target.id)).status, 200);
  const targetState = await state(admin, target.id);
  const branchOnlyItem = targetState.items.find(record => record.name === item.name);
  assert.ok(branchOnlyItem);
  assert.ok(!targetState.items.some(record => record.id === "i0"));
  const primaryState = await state(admin, primary);
  assert.ok(!primaryState.items.some(record => record.name === item.name));
  assert.ok(primaryState.items.some(record => record.id === "i0"));

  assert.equal((await command(master,"settings",{autoMinRequests:true,allowManualInSales:true},randomUUID(),primary)).status,200);
  assert.equal((await command(master,"settings",{autoMinRequests:false,allowManualInSales:false},randomUUID(),target.id)).status,200);
  assert.equal((await state(master,primary)).settings.auto_min_requests,true);
  assert.equal((await state(master,target.id)).settings.auto_min_requests,false);

  const productA = await command(admin, "catalogProduct", { name: "Produto A", code: "BRANCH-CODE", price: 990, kind: "PRODUCT", options: [] }, randomUUID(), primary);
  assert.equal(productA.status, 200);
  const productB = await command(admin, "catalogProduct", { name: "Produto B", code: "BRANCH-CODE", price: 1090, kind: "PRODUCT", options: [] }, randomUUID(), target.id);
  assert.equal(productB.status, 200, "códigos do catálogo podem se repetir entre filiais");
  const primaryProduct = (await state(admin, primary)).catalog.find(record => record.pdv_code === "BRANCH-CODE");
  const targetProduct = (await state(admin, target.id)).catalog.find(record => record.pdv_code === "BRANCH-CODE");
  assert.ok(primaryProduct && targetProduct && primaryProduct.id !== targetProduct.id);
  assert.equal((await command(admin,"categoryCreate",{name:"Categoria compartilhada"},randomUUID(),primary)).status,200);
  assert.ok((await state(admin,primary)).categories.includes("Categoria compartilhada"));
  assert.ok(!(await state(admin,target.id)).categories.includes("Categoria compartilhada"));
  assert.equal((await command(admin,"categoryCreate",{name:"Categoria compartilhada"},randomUUID(),target.id)).status,200,"nomes de categorias podem ser reutilizados em outra filial");
  assert.equal((await command(admin,"categoryCreate",{name:"Categoria somente A"},randomUUID(),primary)).status,200);
  const badCategory = await command(admin,"item",{name:"Categoria cruzada",category:"Categoria somente A",unit:"kg",current:0,min:0,ideal:0,mode:"MANUAL",active:true},randomUUID(),target.id);
  assert.equal(badCategory.status,409,"não aceita categoria pertencente a outra filial");
  const foreignUpdate = await command(admin, "catalogProduct", { id: primaryProduct.id, name: "Tentativa cruzada", code: "BRANCH-CODE-2", price: 1, kind: "PRODUCT", options: [] }, randomUUID(), target.id);
  assert.equal(foreignUpdate.status, 404, "não pode alterar produto de outra filial por ID");

  const unauthorized = await command(operator, "request", {
    itemId: branchOnlyItem.id,
    urgent: false,
    notes: "teste sem vínculo",
  }, randomUUID(), target.id);
  assert.equal(unauthorized.status, 409);
});

test("login bloqueia depois de dez tentativas e registra um único evento de throttling", async () => {
  assert.equal((await call("login", {
    body: { email: "master@nordeschina.demo", password: "Nordeschina2026!" },
  })).status, 200, "login válido reinicia a janela do limitador");
  const before = await call("security", { cookie: master });
  assert.equal(before.status, 200);
  for (let attempt = 0; attempt < 10; attempt++) {
    assert.equal((await call("login", {
      body: { email: "nao-existe@example.com", password: "senha-incorreta" },
    })).status, 401);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal((await call("login", {
      body: { email: "nao-existe@example.com", password: "senha-incorreta" },
    })).status, 429);
  }
  const report = await call("security", { cookie: master });
  assert.equal(report.status, 200);
  assert.equal(
    report.body.summary.throttled_logins - before.body.summary.throttled_logins,
    1,
  );
});
