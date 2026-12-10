// Private RPC only. This reader never routes an HTTP request into the Admin API.
export async function getDashboardInbox(env: Pick<Bindings, 'DB'>, input: { address?: string; limit?: number; offset?: number } = {}) {
    const address = String(input.address || '').trim();
    const limit = input.limit ?? 20, offset = input.offset ?? 0;
    if (address.length > 254 || /[\r\n\0]/.test(address)
        || !Number.isInteger(limit) || limit < 1 || limit > 100
        || !Number.isInteger(offset) || offset < 0 || offset > 1000000) throw new Error('Invalid inbox query');
    const where = address ? ' WHERE address = ?' : '';
    const args = address ? [address] : [];
    const { results } = await env.DB.prepare(
        `SELECT id, source, address, raw, metadata, created_at, message_id FROM raw_mails${where} ORDER BY id DESC LIMIT ? OFFSET ?`
    ).bind(...args, limit, offset).all();
    const count = offset === 0 ? await env.DB.prepare(`SELECT COUNT(*) AS count FROM raw_mails${where}`).bind(...args).first('count') : 0;
    return { results, count };
}
