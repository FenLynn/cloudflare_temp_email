// Mail and its delivery record commit together via the insert trigger. No mail
// content crosses this event channel; the receiver uses the private reader RPC.
import { ensureMailReadState } from './mail-read-state.ts';
const initialized = new WeakMap<object, Promise<unknown>>();
const enabled = (env: Bindings) => env.MAIL_EVENTS_ENABLED === true || env.MAIL_EVENTS_ENABLED === 'true';

type MailEvent = { id: string; mailId: number; recipient: string; messageId: string; receivedAt: string };
type OutboxRow = { id: string; mail_id: number; recipient: string; message_id: string; received_at: string; attempts: number };

export async function ensureMailEvents(env: Bindings) {
    if (!initialized.has(env.DB)) {
        const promise = env.DB.batch([
            env.DB.prepare(`CREATE TABLE IF NOT EXISTS dashboard_mail_outbox (
                id TEXT PRIMARY KEY, mail_id INTEGER NOT NULL, recipient TEXT NOT NULL,
                message_id TEXT NOT NULL DEFAULT '', received_at TEXT NOT NULL DEFAULT '',
                attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
                lease_token TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0,
                delivered_at INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL)`),
            env.DB.prepare('CREATE INDEX IF NOT EXISTS dashboard_mail_outbox_due ON dashboard_mail_outbox(delivered_at, next_at, lease_until)'),
            env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS dashboard_mail_received AFTER INSERT ON raw_mails BEGIN
                INSERT INTO dashboard_mail_outbox(id, mail_id, recipient, message_id, received_at, created_at)
                VALUES(lower(hex(randomblob(16))), NEW.id, lower(COALESCE(NEW.address, '')),
                    COALESCE(NEW.message_id, ''), COALESCE(NEW.created_at, ''), CAST(strftime('%s','now') AS INTEGER) * 1000);
                END`),
        ]).catch(error => { initialized.delete(env.DB); throw error; });
        initialized.set(env.DB, promise);
    }
    await initialized.get(env.DB);
}

function eventFor(row: OutboxRow): MailEvent {
    return { id: row.id, mailId: Number(row.mail_id), recipient: row.recipient, messageId: row.message_id, receivedAt: row.received_at };
}

export async function listPendingMailEvents(env: Bindings, limit = 20) {
    if (!enabled(env)) return { enabled: false, items: [] };
    await ensureMailEvents(env);
    const rows = await env.DB.prepare(`SELECT * FROM dashboard_mail_outbox WHERE delivered_at = 0 AND next_at <= ?
        AND lease_until <= ? ORDER BY mail_id, created_at LIMIT ?`).bind(Date.now(), Date.now(), Math.min(30, Math.max(1, Number(limit) || 20))).all<OutboxRow>();
    return { enabled: true, items: (rows.results || []).map(eventFor) };
}

export async function acknowledgeMailEvent(env: Bindings, id: string) {
    if (!/^[a-f0-9]{32}$/.test(id)) return { ok: false };
    await ensureMailEvents(env);
    await env.DB.prepare(`UPDATE dashboard_mail_outbox SET delivered_at = ?, last_error = '', lease_until = 0
        WHERE id = ? AND delivered_at = 0`).bind(Date.now(), id).run();
    return { ok: true };
}

export async function readMailEventReference(env: Bindings, id: string) {
    if (!/^[a-f0-9]{32}$/.test(id)) return null;
    await ensureMailEvents(env);
    // Match the original mail identity as well as its row ID: deleted SQLite
    // row IDs can be reused, and must never substitute a different message.
    return env.DB.prepare(`SELECT m.id FROM dashboard_mail_outbox e JOIN raw_mails m ON m.id = e.mail_id
        AND lower(COALESCE(m.address,'')) = e.recipient AND COALESCE(m.message_id,'') = e.message_id
        AND COALESCE(m.created_at,'') = e.received_at WHERE e.id = ?`).bind(id).first<{ id: number }>();
}

export async function markMailEventRead(env: Bindings, id: string) {
    if (!/^[a-f0-9]{32}$/.test(id)) return { ok: false };
    await ensureMailEvents(env);
    await ensureMailReadState(env);
    const result = await env.DB.prepare(`INSERT INTO dashboard_mail_reads(mail_id, recipient, message_id, received_at, read_at)
        SELECT m.id, e.recipient, e.message_id, e.received_at, ? FROM dashboard_mail_outbox e
        JOIN raw_mails m ON m.id = e.mail_id AND lower(COALESCE(m.address,'')) = e.recipient
            AND COALESCE(m.message_id,'') = e.message_id AND COALESCE(m.created_at,'') = e.received_at
        WHERE e.id = ?
        ON CONFLICT(mail_id) DO UPDATE SET recipient = excluded.recipient, message_id = excluded.message_id,
            received_at = excluded.received_at, read_at = excluded.read_at`).bind(new Date().toISOString(), id).run();
    return { ok: Number(result.meta.changes) > 0 };
}

export async function mailEventStatus(env: Bindings) {
    if (!enabled(env)) return { enabled: false, pending: 0, lastDeliveredAt: null };
    await ensureMailEvents(env);
    return { enabled: true, ...await env.DB.prepare(`SELECT SUM(CASE WHEN delivered_at = 0 THEN 1 ELSE 0 END) AS pending,
        MAX(NULLIF(delivered_at, 0)) AS lastDeliveredAt FROM dashboard_mail_outbox`).first() };
}

export async function dispatchMailEvents(env: Bindings, mailId?: number) {
    if (!enabled(env) || !env.DASHBOARD_MAIL_EVENTS?.accept) return;
    await ensureMailEvents(env);
    const rows = await env.DB.prepare(`SELECT * FROM dashboard_mail_outbox WHERE delivered_at = 0
        AND next_at <= ? AND lease_until <= ? ${mailId ? 'AND mail_id = ?' : ''} ORDER BY mail_id LIMIT 10`)
        .bind(...(mailId ? [Date.now(), Date.now(), mailId] : [Date.now(), Date.now()])).all<OutboxRow>();
    for (const row of rows.results || []) {
        const token = crypto.randomUUID();
        const claimed = await env.DB.prepare(`UPDATE dashboard_mail_outbox SET lease_token = ?, lease_until = ?
            WHERE id = ? AND delivered_at = 0 AND lease_until <= ?`).bind(token, Date.now() + 60_000, row.id, Date.now()).run();
        if (!claimed.meta.changes) continue;
        try {
            const receipt = await env.DASHBOARD_MAIL_EVENTS.accept(eventFor(row));
            if (!receipt?.ok) throw new Error('receiver_not_acknowledged');
            await acknowledgeMailEvent(env, row.id);
        } catch {
            const attempts = row.attempts + 1;
            const delay = Math.min(21_600_000, 30_000 * 2 ** Math.min(attempts - 1, 10));
            await env.DB.prepare(`UPDATE dashboard_mail_outbox SET attempts = ?, next_at = ?, lease_until = 0,
                last_error = 'delivery_failed' WHERE id = ? AND lease_token = ? AND delivered_at = 0`)
                .bind(attempts, Date.now() + delay, row.id, token).run();
        }
    }
    await env.DB.prepare('DELETE FROM dashboard_mail_outbox WHERE delivered_at > 0 AND delivered_at < ?').bind(Date.now() - 30 * 86_400_000).run();
    await ensureMailReadState(env);
    await env.DB.prepare('DELETE FROM dashboard_mail_reads WHERE NOT EXISTS(SELECT 1 FROM raw_mails WHERE raw_mails.id = dashboard_mail_reads.mail_id)').run();
}
