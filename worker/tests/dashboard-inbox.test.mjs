import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { getDashboardInbox } from '../src/dashboard-inbox.ts';

test('private inbox reader paginates and filters using SELECT only and returns no credentials', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE raw_mails(id INTEGER PRIMARY KEY,source TEXT,address TEXT,raw TEXT,metadata TEXT,created_at TEXT,message_id TEXT,secret_column TEXT);
    INSERT INTO raw_mails VALUES(1,'sender','owner@test','Subject: one',NULL,'2026-12-10','one','never expose'),(2,'sender','other@test','Subject: two',NULL,'2026-12-10','two','never expose');`);
  const queries = [];
  const env = { DB: { prepare(sql) { queries.push(sql); let values = []; return { bind(...v) { values = v; return this; }, async all() { return { results: db.prepare(sql).all(...values) }; }, async first(column) { return db.prepare(sql).get(...values)?.[column]; } }; } } };
  const first = await getDashboardInbox(env, { limit: 1 });
  assert.equal(first.count, 2); assert.equal(first.results[0].id, 2);
  assert.equal(first.results[0].secret_column, undefined);
  assert.equal((await getDashboardInbox(env, { limit: 1, offset: 1 })).results[0].id, 1);
  assert.deepEqual((await getDashboardInbox(env, { address: 'owner@test' })).results.map(row => row.id), [1]);
  assert.deepEqual((await getDashboardInbox(env, { address: "' OR 1=1 --" })).results, []);
  for (const input of [{ limit: 101 }, { offset: -1 }, { offset: 1.1 }, { address: '\0' }, { address: 'a'.repeat(255) }]) await assert.rejects(getDashboardInbox(env, input), /Invalid inbox query/);
  assert.ok(queries.every(sql => /^SELECT\b/.test(sql)));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM raw_mails').get().n, 2);
});
