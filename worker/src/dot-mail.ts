import PostalMime from 'postal-mime';

type Pair = { sender: string; peer: string };

type Letter = { seq: number; thread: string; title: string; state: string; body: string; mid: string; created: number };
type Delivery = (mail: Pair & { text: string; subject: string; headers: Record<string,string> }) => Promise<void>;
type Query = { original?: number; thread?: string; before?: number; version?: string };
type Command = { id: string; thread: string; text: string; channel: string };
const key = /^[a-f0-9]{32}$/;
const messageId = /^<[^<>\s\x00-\x1f\x7f]{1,250}>$/;
const initialized = new WeakMap<object, Promise<unknown>>();

async function ensure(db: D1Database) {
    if (!initialized.has(db)) {
        initialized.set(db, db.batch([
            db.prepare(`CREATE TABLE IF NOT EXISTS dashboard_dot_link (
                id INTEGER PRIMARY KEY CHECK(id=1), sender TEXT NOT NULL, peer TEXT NOT NULL)`),
            db.prepare(`CREATE TABLE IF NOT EXISTS dashboard_dot_messages (
                seq INTEGER PRIMARY KEY, nonce TEXT UNIQUE NOT NULL, thread TEXT NOT NULL,
                title TEXT NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL, mid TEXT NOT NULL, created INTEGER NOT NULL,
                read_at INTEGER, original TEXT)`),
            db.prepare('CREATE INDEX IF NOT EXISTS dot_thread ON dashboard_dot_messages(thread,seq)'),
            db.prepare('CREATE INDEX IF NOT EXISTS dot_time ON dashboard_dot_messages(created)'),
            db.prepare('CREATE INDEX IF NOT EXISTS dot_mid ON dashboard_dot_messages(mid)'),
        ]).catch(error => { initialized.delete(db); throw error; }));
    }
    await initialized.get(db);
}

// Discover only an owner-initiated conversation, never an address from incoming mail.
// Pin the displayed pair at first send. Subsequent sendbox entries cannot redirect it.
async function discover(db: D1Database, domains: string[]): Promise<Pair | null> {
    const pairs = new Map<string, Pair>();
    for (const domain of domains.slice(0, 12)) {
        const sender = 'dot@' + domain.toLowerCase();
        if (!/^dot@[a-z0-9.-]+$/.test(sender)) continue;
        const rows = await db.prepare(`SELECT CASE WHEN json_valid(raw) THEN json_extract(raw,'$.to_mail') END AS recipient
            FROM sendbox WHERE address=? ORDER BY id DESC LIMIT 100`).bind(sender).all<{recipient: string}>();
        for (const row of rows.results) {
            const peer = String(row.recipient || '').trim().toLowerCase();
            if (/^[a-z0-9][a-z0-9.-]{0,29}@(?:[a-z0-9-]{1,63}\.)?dotmail\.com$/.test(peer))
                pairs.set(sender + '>' + peer, { sender, peer });
        }
    }
    return pairs.size === 1 ? [...pairs.values()][0] : null;
}

const channel = (pair: Pair) => pair.sender + '>' + pair.peer;
const unavailable = { error: '没有找到唯一的 Dot 发信记录，请核对 Tempmail 已发送中的 dot 邮箱和 Dot 地址。' };
const linkFor = (db: D1Database) => db.prepare('SELECT * FROM dashboard_dot_link WHERE id=1').first<Pair>();

// Deliver directly to the chat archive, so even an unopened conversation cannot
// trigger inbox notifications. Fall through to the ordinary inbox on any failure.
export async function acceptDotReply(db: D1Database, recipient: string, raw: string) {
    if (!/^dot@/i.test(recipient)) return false;
    await ensure(db);
    const link = await linkFor(db);
    if (!link || link.sender !== recipient.toLowerCase()) return false;
    const mail = await PostalMime.parse(raw);
    if (mail.from?.address?.toLowerCase() !== link.peer) return false;
    const mid = messageId.test(mail.messageId || '') ? mail.messageId! : '';
    const refs = [mail.inReplyTo, ...(mail.references || '').split(/\s+/).reverse()]
        .filter((value): value is string => !!value && messageId.test(value)).slice(0, 12);
    let parent: Pick<Letter,'thread'|'title'> | null = null;
    if (refs.length) {
        const rows = await db.prepare(`SELECT thread,title,mid FROM dashboard_dot_messages WHERE mid IN (${refs.map(() => '?').join(',')})`)
            .bind(...refs).all<Letter>();
        parent = refs.map(ref => rows.results.find(item => item.mid === ref)).find(Boolean) || null;
    }
    const subject = (mail.subject || '').replace(/\s+/g, ' ').trim();
    const tag = subject.match(/\[Dot-([a-f0-9]{16})\]/i)?.[1]?.toLowerCase();
    if (!parent && tag) {
        const hits = await db.prepare('SELECT DISTINCT thread,title FROM dashboard_dot_messages WHERE thread GLOB ? LIMIT 2')
            .bind(tag + '*').all<Letter>();
        if (hits.results.length === 1) parent = hits.results[0];
    }
    // Independent updates get their own thread. Do not guess based on send order.
    const thread = parent?.thread || crypto.randomUUID().replaceAll('-', '');
    const title = parent?.title || subject.slice(0, 60) || 'Dot 来信';
    const plain = mail.text?.trim() || (mail.html || '').replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi,'')
        .replace(/<br\s*\/?>|<\/(p|li|div)>/gi,'\n').replace(/<[^>]+>/g,'').replace(/&nbsp;/g,' ')
        .replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&').trim();
    const body = (plain.slice(0, 64000) || '请下载原邮件查看') +
        (plain.length > 64000 ? '\n（长邮件已截取）' : '') + (mail.attachments?.length ? '\n（附件见原邮件）' : '');
    const now = Date.now();
    const nonce = 'mail:' + (mid || crypto.randomUUID());
    const saved = await db.prepare(`INSERT INTO dashboard_dot_messages(nonce,thread,title,state,body,mid,created,read_at,original)
        VALUES (?,?,?,'received',?,?,?,?,?) ON CONFLICT(nonce) DO NOTHING`)
        .bind(nonce,thread,title,body,mid,now,now,raw).run();
    return saved.success;
}

export async function readDot(db: D1Database, domains: string[], input: Query) {
    if (input.thread && !key.test(input.thread)) return {error:'任务编号无效'};
    await ensure(db);
    const link = await linkFor(db);
    const pair = link || await discover(db, domains);
    if (!pair) return unavailable;
    if (input.original) {
        const row = await db.prepare("SELECT original FROM dashboard_dot_messages WHERE seq=? AND state='received'")
            .bind(input.original).first<{original:string}>();
        return row || {error:'原邮件不存在'};
    }
    const head = await db.prepare('SELECT seq,state FROM dashboard_dot_messages ORDER BY seq DESC LIMIT 1').first<Letter>();
    const version = head ? head.seq + '-' + head.state : 'empty';
    if (link && input.version === version && !input.before) return { unchanged:true };
    const {results:threads} = await db.prepare(`SELECT thread,title,state,created,seq FROM dashboard_dot_messages
        WHERE seq IN (SELECT max(seq) FROM dashboard_dot_messages GROUP BY thread ORDER BY max(seq) DESC LIMIT 150)
        ORDER BY seq DESC`).all<Letter>();
    const active = input.thread ?? threads[0]?.thread ?? '';
    const messages = active ? (await db.prepare(`SELECT seq,thread,state,body,created,CASE WHEN state!=\'received\' THEN nonce END AS requestId FROM dashboard_dot_messages
        WHERE thread=? AND seq<? ORDER BY seq DESC LIMIT 41`).bind(active, input.before || Number.MAX_SAFE_INTEGER).all<Letter>()).results : [];
    return { channel:channel(pair), active, threads, messages:messages.slice(0,40).reverse(), older:messages.length>40, version };
}

export async function sendDot(db: D1Database, domains: string[], input: Command, deliver: Delivery) {
    if (!key.test(input.id) || (input.thread && !key.test(input.thread)) || !input.text?.trim() ||
        input.text.length > 12000 || input.text.includes('\0')) return { error:'请检查任务内容' };
    await ensure(db);
    let link = await linkFor(db);
    if (!link) {
        const pair = await discover(db, domains);
        if (!pair || channel(pair) !== input.channel) return unavailable;
        await db.prepare('INSERT OR IGNORE INTO dashboard_dot_link(id,sender,peer) VALUES (1,?,?)')
            .bind(pair.sender,pair.peer).run();
        link = await linkFor(db);
    }
    if (!link || channel(link) !== input.channel || !domains.includes(link.sender.split('@')[1])) return unavailable;
    const parent = input.thread ? await db.prepare('SELECT thread,mid,title FROM dashboard_dot_messages WHERE thread=? ORDER BY seq DESC LIMIT 1')
        .bind(input.thread).first<Letter>() : null;
    if (input.thread && !parent) return { error:'任务不存在，请刷新' };
    const thread = parent?.thread || input.id;
    const title = parent?.title || Array.from(input.text.trim().replace(/\s+/g,' ')).slice(0,40).join('');
    const subject = (parent ? 'Re: ' : '') + '[Dot-' + thread.slice(0,16) + '] ' + title.replace(/[\x00-\x1f\x7f]/g,' ');
    const mid = '<dot-' + input.id + '@' + link.sender.split('@')[1] + '>';
    const headers: Record<string,string> = { 'Message-ID':mid };
    if (parent?.mid && messageId.test(parent.mid)) {
        headers['In-Reply-To'] = parent.mid;
        headers.References = parent.mid;
    }
    // Claim before calling the transport. Neither concurrent clicks nor retries can send twice.
    const now = Date.now();
    const claim = await db.prepare(`INSERT OR IGNORE INTO dashboard_dot_messages(nonce,thread,title,state,body,mid,created)
        SELECT ?,?,?,'pending',?,?,? WHERE NOT EXISTS
        (SELECT 1 FROM dashboard_dot_messages WHERE created>? AND state<>'received' LIMIT 1 OFFSET 9)`)
        .bind(input.id,thread,title,input.text,mid,now,now-60000).run();
    if (!claim.meta.changes) {
        const previous = await db.prepare('SELECT thread,body,state FROM dashboard_dot_messages WHERE nonce=?').bind(input.id).first<Letter>();
        if (!previous) return {error:'发送较频繁，请稍后再试'};
        if (previous.thread !== thread || previous.body !== input.text) return {error:'消息编号已使用，请刷新'};
        return {thread, state:previous.state};
    }
    let state = 'unknown';
    try {
        await deliver({ sender:link.sender,peer:link.peer,subject,headers,text:input.text });
        state = 'sent';
    } catch { /* A lost acknowledgement does not mean that delivery failed. */ }
    await db.prepare('UPDATE dashboard_dot_messages SET state=? WHERE nonce=?').bind(state,input.id).run();
    return {thread,state};
}
