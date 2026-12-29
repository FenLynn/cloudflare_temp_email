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

export const getMailNotificationStatus = async (
    env: Pick<Bindings, "DB">,
    requestedSeenId: unknown = 0,
    countFromStart = false
) => {
    const parsedSeenId = Number.parseInt(String(requestedSeenId || ""), 10);
    const seenId = Number.isFinite(parsedSeenId) && parsedSeenId > 0 ? parsedSeenId : 0;
    await ensureMailReadState(env);
    // Only the dashboard's initialized empty inbox requests this. Metadata-only
    // callers (including the calendar) keep the existing cheap zero-cursor path.
    const fromStart = countFromStart === true && requestedSeenId === 0;
    const [latestRow, countRow, unreadRow] = await Promise.all([
        env.DB.prepare(`SELECT id FROM raw_mails ORDER BY id DESC LIMIT 1`).first<{ id: number }>(),
        env.DB.prepare(fromStart
            ? `SELECT COUNT(*) AS count, COUNT(*) FILTER (WHERE NOT EXISTS (
                SELECT 1 FROM dashboard_mail_reads r WHERE ${MAIL_READ_MATCH}
              )) AS unread FROM raw_mails m`
            : `SELECT COUNT(*) AS count FROM raw_mails`).first<{ count: number; unread?: number }>(),
        seenId
            ? env.DB.prepare(`SELECT COUNT(*) AS count FROM raw_mails m WHERE m.id > ?
                AND NOT EXISTS(SELECT 1 FROM dashboard_mail_reads r WHERE ${MAIL_READ_MATCH})`)
                .bind(seenId).first<{ count: number }>()
            : Promise.resolve({ count: 0 }),
    ]);

    return {
        latestId: latestRow?.id || null,
        total: Number(countRow?.count || 0),
        unreadCount: Number(countRow?.unread ?? unreadRow?.count ?? 0),
        generatedAt: new Date().toISOString(),
    };
};
