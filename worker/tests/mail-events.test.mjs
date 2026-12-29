import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureMailEvents, dispatchMailEvents, listPendingMailEvents, acknowledgeMailEvent, readMailEventReference, markMailEventRead } from '../src/mail-events.ts';
import { MAIL_READ_MATCH, getMailNotificationStatus } from '../src/mail-read-state.ts';

function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('CREATE TABLE raw_mails(id INTEGER PRIMARY KEY, address TEXT, message_id TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)');
  const DB = { prepare(sql) { let args = []; const query = { bind(...values) { args = values; return query; }, async run() { const value = db.prepare(sql).run(...args); return { meta: { changes: Number(value.changes) } }; }, async first() { return db.prepare(sql).get(...args) || null; }, async all() { return { results: db.prepare(sql).all(...args) }; } }; return query; }, async batch(queries) { db.exec('BEGIN'); try { for (const query of queries) await query.run(); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; } } };
  return { db, env: { DB, MAIL_EVENTS_ENABLED: true } };
}

test('new mail creates an atomic outbox event; preexisting mail is not backfilled', async t => {
  const { db, env } = fixture(t);
  db.exec("INSERT INTO raw_mails(address,message_id) VALUES('owner@example.com','<old>')");
  await ensureMailEvents(env);
  db.exec("INSERT INTO raw_mails(address,message_id) VALUES('owner@example.com','<new>')");
  const events = await listPendingMailEvents(env); assert.equal(events.items.length, 1); assert.equal(events.items[0].messageId, '<new>');
  db.exec("CREATE TRIGGER fail_event BEFORE INSERT ON dashboard_mail_outbox BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
  assert.throws(() => db.exec("INSERT INTO raw_mails(address) VALUES('other@example.com')"), /fixture rollback/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM raw_mails').get().n, 2);
});

test('delivery failure persists, acknowledgement completes it, and deleted mail cannot be replaced by a reused ID', async t => {
  const { db, env } = fixture(t); await ensureMailEvents(env);
  db.exec("INSERT INTO raw_mails(id,address,message_id) VALUES(1,'owner@example.com','<original>')");
  const event = (await listPendingMailEvents(env)).items[0];
  let calls = 0; env.DASHBOARD_MAIL_EVENTS = { async accept() { calls++; throw new Error('unavailable'); } };
  await dispatchMailEvents(env); assert.equal(calls, 1); assert.equal(db.prepare('SELECT delivered_at FROM dashboard_mail_outbox').get().delivered_at, 0);
  await acknowledgeMailEvent(env, event.id); assert.equal((await listPendingMailEvents(env)).items.length, 0);
  db.exec("DELETE FROM raw_mails WHERE id=1; INSERT INTO raw_mails(id,address,message_id) VALUES(1,'owner@example.com','<different>')");
  assert.equal(await readMailEventReference(env, event.id), null);
});

test('reading a handled event preserves unrelated unread mail and cannot read a replacement row', async t => {
  const { db, env } = fixture(t); await ensureMailEvents(env);
  db.exec("INSERT INTO raw_mails(id,address,message_id) VALUES(1,'owner@example.com','<unrelated>'),(2,'owner@example.com','<handled>')");
  const event = (await listPendingMailEvents(env)).items.find(item => item.mailId === 2);
  assert.equal((await markMailEventRead(env, 'invalid')).ok, false);
  assert.equal((await markMailEventRead(env, event.id)).ok, true);
  assert.equal((await markMailEventRead(env, event.id)).ok, true, 'retry is idempotent');
  const unread = () => db.prepare(`SELECT m.id FROM raw_mails m WHERE NOT EXISTS(SELECT 1 FROM dashboard_mail_reads r WHERE ${MAIL_READ_MATCH}) ORDER BY m.id`).all().map(row => row.id);
  assert.deepEqual(unread(), [1]);
  db.exec("DELETE FROM raw_mails WHERE id=2; INSERT INTO raw_mails(id,address,message_id) VALUES(2,'owner@example.com','<replacement>')");
  assert.equal((await markMailEventRead(env, event.id)).ok, false);
  assert.deepEqual(unread(), [1, 2]);
});

test('initialized empty inbox counts new arrivals but metadata callers stay quiet', async t => {
  const { db, env } = fixture(t);
  const read = (id = 0, fromStart = true) => getMailNotificationStatus(env, id, fromStart);
  assert.equal((await read()).unreadCount, 0);
  db.exec("INSERT INTO raw_mails(id,address,message_id) VALUES(1,'owner@example.com','one')");
  assert.equal((await read()).unreadCount, 1);
  assert.equal((await getMailNotificationStatus(env, 0)).unreadCount, 0);
  db.exec("INSERT INTO dashboard_mail_reads SELECT id,address,message_id,created_at,CURRENT_TIMESTAMP FROM raw_mails");
  assert.equal((await read()).unreadCount, 0);
  for(let i=2;i<=26;i++) db.prepare("INSERT INTO raw_mails(id,address,message_id) VALUES(?,'owner@example.com',?)").run(i,String(i));
  assert.equal((await read()).unreadCount, 25);
  assert.equal((await read(24,false)).unreadCount, 2);
  assert.equal((await read(26,false)).unreadCount, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dashboard_mail_reads').get().n, 1);
});
