import { after, test } from "node:test";
import assert from "node:assert/strict";
import { consumeWindowAttempt, pruneExpiredBuckets } from "../server/rate-limit.mjs";

const previousEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  DEMO_DB: process.env.DEMO_DB,
  NODE_ENV: process.env.NODE_ENV,
};
delete process.env.DATABASE_URL;
process.env.DEMO_DB = "memory://backend-hardening";
process.env.NODE_ENV = "test";
const dbModule = await import("../server/db.mjs");
for (const [key, value] of Object.entries(previousEnv)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

after(async () => {
  await dbModule.db.close();
});

test("senha válida verifica e hashes inválidos falham sem lançar exceção", () => {
  const password = "SenhaDeTeste123!";
  const stored = dbModule.hash(password);
  assert.equal(dbModule.verify(password, stored), true);
  assert.equal(dbModule.verify("outra senha", stored), false);

  for (const malformed of [
    null,
    "",
    "sem-separador",
    `${"a".repeat(32)}:curto`,
    `${"g".repeat(32)}:${"f".repeat(128)}`,
    `${"a".repeat(32)}:${"0".repeat(128)}`,
  ]) {
    assert.doesNotThrow(() => dbModule.verify(password, malformed));
    assert.equal(dbModule.verify(password, malformed), false);
  }
});

test("limitador aplica janela, expiração e teto de memória sem varrer cada pedido", () => {
  const buckets = new Map();
  const config = { limit: 2, windowMs: 1000, maxEntries: 2, now: 100 };
  assert.equal(consumeWindowAttempt(buckets, "ip-a", config).allowed, true);
  assert.equal(consumeWindowAttempt(buckets, "ip-a", config).allowed, true);
  const blocked = consumeWindowAttempt(buckets, "ip-a", config);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.firstBlocked, true);
  assert.equal(consumeWindowAttempt(buckets, "ip-a", config).firstBlocked, false);

  assert.equal(consumeWindowAttempt(buckets, "ip-a", { ...config, now: 1100 }).allowed, true);
  consumeWindowAttempt(buckets, "ip-b", config);
  consumeWindowAttempt(buckets, "ip-a", config); // refresh LRU position
  consumeWindowAttempt(buckets, "ip-c", config);
  assert.equal(buckets.size, 2);
  assert.equal(buckets.has("ip-a"), true);
  assert.equal(buckets.has("ip-c"), true);
  assert.equal(buckets.has("ip-b"), false);
  assert.equal(pruneExpiredBuckets(buckets, 2200), 2);
  assert.equal(buckets.size, 0);
});
