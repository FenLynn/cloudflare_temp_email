const ready = new WeakMap<object, Promise<unknown>>();

export async function ensureMailReadState(env: Pick<Bindings, 'DB'>) {
    if (!ready.has(env.DB)) {
        const promise = env.DB.prepare(`CREATE TABLE IF NOT EXISTS dashboard_mail_reads (
            mail_id INTEGER PRIMARY KEY, recipient TEXT NOT NULL, message_id TEXT NOT NULL,
            received_at TEXT NOT NULL, read_at TEXT NOT NULL
        )`).run().catch(error => { ready.delete(env.DB); throw error; });
        ready.set(env.DB, promise);
    }
    await ready.get(env.DB);
}

// The full identity prevents an old read mark from hiding a new mail with a reused ID.
export const MAIL_READ_MATCH = `r.mail_id = m.id AND r.recipient = lower(COALESCE(m.address,''))
    AND r.message_id = COALESCE(m.message_id,'') AND r.received_at = COALESCE(m.created_at,'')`;
