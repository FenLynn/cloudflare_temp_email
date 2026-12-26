import PostalMime from 'postal-mime';
import { prepareDotFiles, dotFile, type DotFile, type DeliveryFile } from './dot-files.ts';

type Pair = { sender: string; peer: string };

type Letter = { seq: number; thread: string; title: string; state: string; body: string; mid: string; created: number };
type Delivery = (mail: Pair & { text: string; subject: string; headers: Record<string,string>; attachments?: DeliveryFile[] }) => Promise<void>;
type Query = { original?: number; thread?: string; before?: number; version?: string };
type Command = { id: string; thread: string; text: string; channel: string; files?: DotFile[] };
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
            db.prepare('CREATE TABLE IF NOT EXISTS dashboard_dot_assets (nonce TEXT PRIMARY KEY, object_key TEXT NOT NULL, bytes INTEGER NOT NULL, files TEXT)'),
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

export async function downloadDot(db:D1Database, bucket:R2Bucket | undefined, seq:number, index?:number) {
    await ensure(db);
    return dotFile(db,bucket,seq,index);
}

// Only non-Dot mail may fall through to ordinary delivery. Keep the original MIME
// bytes intact and leave expensive attachment decoding to an explicit client read.
export async function acceptDotReply(db: D1Database, recipient: string, raw: string | ArrayBuffer, bucket?: R2Bucket) {
    if (!/^dot@/i.test(recipient)) return false;
    await ensure(db);
    const link = await linkFor(db);
    if (!link || link.sender !== recipient.toLowerCase()) return false;
    const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : new Uint8Array(raw);
    const large = bytes.length > 128 * 1024;
    const sample = large ? bytes.slice(0, 96 * 1024) : bytes;
    const mail = await PostalMime.parse(sample).catch(() => {
        const headers = new TextDecoder().decode(sample).split(/\r?\n\r?\n/,1)[0];
        return PostalMime.parse(headers + '\r\n\r\n');
    });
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
    const body = (plain.slice(0, 64000) || (large || mail.attachments?.length ? '' : '请下载原邮件查看')) +
        (plain.length > 64000 ? '\n（长邮件已截取）' : '');
    const now = Date.now();
    const nonce = 'mail:' + (mid || crypto.randomUUID());
    const insert = db.prepare(`INSERT INTO dashboard_dot_messages(nonce,thread,title,state,body,mid,created,read_at,original)
        VALUES (?,?,?,'received',?,?,?,?,?) ON CONFLICT(nonce) DO NOTHING`);
    if ((!large && !mail.attachments?.length) || (!bucket && bytes.length < 1400000)) {
        const summary = large || mail.attachments?.length ? body + '\n（附件见原邮件）' : body;
        await insert.bind(nonce,thread,title,summary,mid,now,now,new TextDecoder().decode(bytes)).run();
        return true;
    }
    if (await db.prepare('SELECT seq FROM dashboard_dot_messages WHERE nonce=?').bind(nonce).first()) return true;
    if (!bucket) throw new Error('Dot archive storage unavailable');
    const objectKey = 'dot/v1/' + crypto.randomUUID();
    if (!await bucket.put(objectKey,bytes)) throw new Error('Dot archive storage failed');
    const [saved] = await db.batch([
        insert.bind(nonce,thread,title,body,mid,now,now,null),
        db.prepare('INSERT INTO dashboard_dot_assets(nonce,object_key,bytes) SELECT ?,?,? WHERE changes()=1')
            .bind(nonce,objectKey,bytes.length)
    ]);
    if (saved.meta.changes === 0) await bucket.delete(objectKey);
    return true;
}

export async function readDot(db: D1Database, domains: string[], input: Query, bucket?: R2Bucket) {
    if (input.thread && !key.test(input.thread)) return {error:'任务编号无效'};
    await ensure(db);
    const link = await linkFor(db);
    const pair = link || await discover(db, domains);
    if (!pair) return unavailable;
    if (input.original) {
        const row = await db.prepare("SELECT original FROM dashboard_dot_messages WHERE seq=? AND state='received'")
            .bind(input.original).first<{original:string}>();
        if (row?.original) return row;
        return {error:row ? '请更新工作台后下载原邮件' : '原邮件不存在'};
    }
    const head = await db.prepare('SELECT seq,state FROM dashboard_dot_messages ORDER BY seq DESC LIMIT 1').first<Letter>();
    const version = head ? head.seq + '-' + head.state : 'empty';
    if (link && input.version === version && !input.before) return { unchanged:true };
    const {results:threads} = await db.prepare(`SELECT thread,title,state,created,seq FROM dashboard_dot_messages
        WHERE seq IN (SELECT max(seq) FROM dashboard_dot_messages GROUP BY thread ORDER BY max(seq) DESC LIMIT 150)
        ORDER BY seq DESC`).all<Letter>();
    const active = input.thread ?? threads[0]?.thread ?? '';
    const messages = active ? (await db.prepare(`SELECT seq,thread,state,body,created,CASE WHEN state!='received' THEN m.nonce END AS requestId,
        a.bytes AS archiveBytes, a.files FROM dashboard_dot_messages m LEFT JOIN dashboard_dot_assets a ON a.nonce=m.nonce
        WHERE thread=? AND seq<? ORDER BY seq DESC LIMIT 41`).bind(active, input.before || Number.MAX_SAFE_INTEGER).all<Letter & {files:string|null}>()).results : [];
    return { channel:channel(pair), active, threads, attachmentsEnabled:!!bucket, fileAccess:true,
        messages:messages.slice(0,40).reverse().map(m=>({...m,files:m.files ? JSON.parse(m.files) : undefined})), older:messages.length>40, version };
}

export async function sendDot(db: D1Database, domains: string[], input: Command, deliver: Delivery, bucket?: R2Bucket) {
    if (!key.test(input.id) || (input.thread && !key.test(input.thread)) || typeof input.text !== 'string' || (!input.text.trim() && !input.files?.length) ||
        input.text.length > 12000 || input.text.includes('\0')) return { error:'请检查任务内容' };
    let upload: ReturnType<typeof prepareDotFiles> | undefined;
    if (input.files !== undefined) {
        if (!bucket) return {error:'附件存储暂不可用，未发送'};
        try { upload = prepareDotFiles(input.files); }
        catch (e) { return {error:(e as Error).message}; }
    }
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
    const title = parent?.title || Array.from(input.text.trim().replace(/\s+/g,' ') || upload?.files[0].name || '附件').slice(0,40).join('');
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
    if (upload && bucket) {
        const objectKey = 'dot/v1/' + crypto.randomUUID();
        try {
            if (!await bucket.put(objectKey,upload.bytes)) throw new Error('Storage unavailable');
            await db.prepare('INSERT INTO dashboard_dot_assets(nonce,object_key,bytes,files) VALUES (?,?,?,?)')
                .bind(input.id,objectKey,upload.bytes.length,JSON.stringify(upload.files)).run();
        } catch {
            await bucket.delete(objectKey).catch(()=>{});
            await db.batch([
                db.prepare('DELETE FROM dashboard_dot_assets WHERE nonce=?').bind(input.id),
                db.prepare("DELETE FROM dashboard_dot_messages WHERE nonce=? AND state='pending'").bind(input.id)
            ]);
            return {error:'附件保存失败，未发送，请重试'};
        }
    }
    let state = 'unknown';
    try {
        await deliver({ sender:link.sender,peer:link.peer,subject,headers,text:input.text || '请查看附件。',attachments: upload?.delivery });
        state = 'sent';
    } catch { /* A lost acknowledgement does not mean that delivery failed. */ }
    await db.prepare('UPDATE dashboard_dot_messages SET state=? WHERE nonce=?').bind(state,input.id).run();
    return {thread,state};
}
