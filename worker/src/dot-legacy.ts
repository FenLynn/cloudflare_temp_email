// The v1 tables are read-only inputs until the caller verifies the replacement
// archive. No DDL or implicit cleanup here: migration can be retried safely.
export type LegacyRow = {
    seq: number; thread: string; title: string; state: string; body: string;
    mid: string; created: number; nonce: string; original?: string | null;
    objectKey?: string | null; bytes?: number;
    files?: {name:string; type:string; size:number}[];
};
type Stored = Omit<LegacyRow,'files'|'bytes'> & {files:string|null; bytes:number|null};
type Link = {sender:string; peer:string};
type Sent = {id:number; address:string; raw:string; created_at?:string};

const messages = 'dashboard_dot_messages';
const assets = 'dashboard_dot_assets';
const link = 'dashboard_dot_link';
const validThread = /^[a-f0-9]{32}$/;

async function tables(db:D1Database) {
    const rows = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN (?,?,?,'sendbox')")
        .bind(messages,assets,link).all<{name:string}>();
    return new Set(rows.results.map(x=>x.name));
}

async function pinned(db:D1Database, schema:Set<string>) {
    if (!schema.has(link)) return null;
    const pair = await db.prepare('SELECT sender,peer FROM dashboard_dot_link WHERE id=1').first<Link>();
    if (pair && (!/^dot@[a-z0-9.-]+$/.test(pair.sender) ||
        !/^[a-z0-9][a-z0-9.-]{0,29}@(?:[a-z0-9-]{1,63}\.)?dotmail\.com$/.test(pair.peer))) {
        throw new Error('Invalid legacy Dot link');
    }
    return pair;
}

export async function legacyLink(db:D1Database) {
    return pinned(db,await tables(db));
}

// Used only to resume an interrupted v1 cleanup. No second list of task IDs is kept.
export async function legacyCleanupRows(db:D1Database) {
    if (!(await tables(db)).has(messages)) return [];
    return (await db.prepare('SELECT seq,thread,created FROM dashboard_dot_messages')
        .all<{seq:number;thread:string;created:number}>()).results;
}

export async function migrateLegacy(db:D1Database, save:(row:LegacyRow)=>Promise<void>) {
    const schema = await tables(db);
    if (!schema.has(messages)) return;
    const attachment = schema.has(assets);
    const sql = 'SELECT m.seq,m.nonce,m.thread,m.title,m.state,m.body,m.mid,m.created,m.original,' +
        (attachment ? 'a.object_key AS objectKey,a.bytes,a.files' : 'NULL AS objectKey,NULL AS bytes,NULL AS files') +
        ' FROM dashboard_dot_messages m ' +
        (attachment ? 'LEFT JOIN dashboard_dot_assets a ON a.nonce=m.nonce ' : '') +
        'WHERE m.seq>? ORDER BY m.seq LIMIT 8';
    let after = 0;
    // An old original can occupy almost 2 MB. Never fetch an unbounded list of raw MIME.
    for (;;) {
        const page = await db.prepare(sql).bind(after).all<Stored>();
        for (const {files,bytes,...row} of page.results) {
            if (!validThread.test(row.thread) || !Number.isSafeInteger(row.seq) || row.seq <= after ||
                (row.objectKey !== null && (!/^dot\/v1\/[a-zA-Z0-9_-]+$/.test(row.objectKey || '') ||
                    !Number.isSafeInteger(bytes) || !bytes || bytes < 0))) {
                throw new Error('Invalid legacy Dot record');
            }
            const list:LegacyRow['files'] = files === null ? undefined : JSON.parse(files);
            if (files !== null && (!Array.isArray(list) || !list.length ||
                list.some(f=>!f || typeof f.name!=='string' || typeof f.type!=='string' || !Number.isSafeInteger(f.size) || f.size<=0) ||
                list.reduce((total,f)=>total+f.size,0)!==bytes)) throw new Error('Invalid legacy Dot files');
            await save({...row,bytes:bytes ?? undefined,files:list});
            after = row.seq;
        }
        if (page.results.length < 8) break;
    }
}

function scope(thread?:string, seq?:number) {
    if (thread !== undefined && !validThread.test(thread)) throw new Error('Invalid Dot thread');
    if (seq !== undefined && (!thread || !Number.isSafeInteger(seq) || seq < 1)) throw new Error('Invalid Dot message');
    return {
        where: thread ? ' WHERE m.thread=?' + (seq ? ' AND m.seq=?' : '') : '',
        args: thread ? (seq ? [thread,seq] : [thread]) : []
    };
}

async function counts(db:D1Database,schema:Set<string>,thread?:string,seq?:number) {
    const {where,args} = scope(thread,seq);
    if (!schema.has(messages)) {
        const count = !thread && schema.has(assets) ? await db.prepare('SELECT COUNT(*) FROM dashboard_dot_assets').first<number>('COUNT(*)') : 0;
        return {messages:0,originals:0,assets:count ?? 0};
    }
    const refCount = !schema.has(assets) ? '0' : thread ? 'COUNT(a.nonce)' : '(SELECT COUNT(*) FROM dashboard_dot_assets)';
    const stmt = db.prepare('SELECT COUNT(*) AS messages,COUNT(m.original) AS originals,' + refCount +
        ' AS assets FROM dashboard_dot_messages m' +
        (schema.has(assets) && thread ? ' LEFT JOIN dashboard_dot_assets a ON a.nonce=m.nonce' : '') + where);
    const row = await (thread ? stmt.bind(...args) : stmt).first<{messages:number;originals:number;assets:number}>();
    if (!row) throw new Error('Dot archive verification unavailable');
    return row;
}

// v1 sendbox omits Message-ID. A tag alone is not ownership evidence: manual
// mail to the same recipient can reuse the subject. Keep unresolved matches.
async function sentCopies(db:D1Database,schema:Set<string>,thread?:string) {
    const out = {matches:[] as Sent[], ambiguous:0};
    if (!schema.has('sendbox')) return out;
    const pair = await pinned(db,schema);
    const prefix = thread?.slice(0,16) || '';
    const rows = await db.prepare("SELECT * FROM sendbox WHERE address LIKE ? AND (CASE WHEN json_valid(raw) THEN json_extract(raw,'$.subject') ELSE raw END) LIKE ?")
        .bind(pair?.sender || 'dot@%', '%[Dot-' + (prefix || '%') + ']%').all<Sent>();
    if (!rows.results.length) return out;
    const previous = schema.has(messages) ? (await db.prepare(
        "SELECT thread,nonce,title,body,created,mid FROM dashboard_dot_messages WHERE state!='received' AND thread GLOB ?")
        .bind(prefix+'*').all<LegacyRow>()).results : [];
    const unique = new Map<string,Sent[]>();
    for (const row of rows.results) {
        let mail;
        try { mail = JSON.parse(row.raw); } catch { out.ambiguous++; continue; }
        const tag = /^(?:Re: )?\[Dot-([a-f0-9]{16})\] /i.exec(mail?.subject)?.[1]?.toLowerCase();
        if (!tag || (prefix && prefix!==tag) || (pair && String(mail.to_mail).toLowerCase()!==pair.peer)) continue;
        const sentAt = Date.parse((row.created_at || '').replace(' ','T')+'Z');
        if (!pair || row.address!==pair.sender || mail.to_mail!==pair.peer || mail.version!=='v2' ||
            mail.from_name!=='' || mail.to_name!=='' || mail.is_html!==false ||
            mail.geoData?.ip!=='unknown' || Object.keys(mail.geoData).length!==1 || !Number.isFinite(sentAt)) {
            out.ambiguous++; continue;
        }
        const hits = previous.filter(m=>{
            const subject = (m.nonce===m.thread ? '' : 'Re: ') + '[Dot-' + tag + '] ' + m.title.replace(/[\x00-\x1f\x7f]/g,' ');
            return m.thread.startsWith(tag) && m.mid==='<dot-'+m.nonce+'@'+pair.sender.split('@')[1]+'>' &&
                subject===mail.subject && (m.body || '请查看附件。')===mail.content &&
                sentAt>=m.created-999 && sentAt<=m.created+300000;
        });
        if (hits.length!==1 || (thread && hits[0].thread!==thread)) { out.ambiguous++; continue; }
        const nonce = hits[0].nonce;
        const copies = unique.get(nonce) || [];
        copies.push(row);
        unique.set(nonce,copies);
    }
    for (const copies of unique.values()) {
        if (copies.length===1) out.matches.push(copies[0]);
        else out.ambiguous += copies.length;
    }
    return out;
}

export async function inspectLegacy(db:D1Database, thread?:string) {
    const schema = await tables(db);
    const data = await counts(db,schema,thread);
    const {matches,ambiguous} = await sentCopies(db,schema,thread);
    return {...data,sent:matches.length,ambiguous};
}

// Only called after v2 catalog verification. Retain the binding,
// all ordinary mail, and the text/nonce association on attachment-only cleanup.
export async function clearLegacy(db:D1Database,thread:string,mode:'delete'|'files',seq?:number) {
    if (!validThread.test(thread) || (mode!=='delete' && mode!=='files') || (mode==='delete' && seq!==undefined))
        throw new Error('Invalid legacy Dot cleanup scope');
    return removeMatched(db,thread,mode,seq);
}

export async function clearAllLegacy(db:D1Database) {
    return removeMatched(db,undefined,'delete');
}

// One batch for a whole expiry run, even when the legacy archive spans many threads.
export async function clearLegacyFiles(db:D1Database,seqs:number[]) {
    if (!seqs.length) return {remaining:0};
    if (!seqs.every(seq=>Number.isSafeInteger(seq)&&seq>0)) throw Error('Invalid Dot file cleanup scope');
    const schema=await tables(db);
    if (!schema.has(messages)) return {remaining:0};
    const ids=JSON.stringify(seqs);
    const condition=' WHERE seq IN (SELECT value FROM json_each(?))';
    const work:D1PreparedStatement[]=[];
    if (schema.has(assets)) work.push(db.prepare('DELETE FROM dashboard_dot_assets WHERE nonce IN (SELECT nonce FROM dashboard_dot_messages'+condition+')').bind(ids));
    work.push(db.prepare('UPDATE dashboard_dot_messages SET original=NULL'+condition+' AND original IS NOT NULL').bind(ids));
    await db.batch(work);
    const stmt='SELECT COUNT(*) AS n FROM dashboard_dot_messages'+condition+
        ' AND (original IS NOT NULL'+(schema.has(assets)?' OR nonce IN (SELECT nonce FROM dashboard_dot_assets)':'')+')';
    const remaining=await db.prepare(stmt).bind(ids).first<number>('n');
    if (remaining===null) throw Error('Unable to verify old files');
    return {remaining};
}

async function removeMatched(db:D1Database,thread:string|undefined,mode:'delete'|'files',seq?:number) {
    const {where,args} = scope(thread,seq);
    const schema = await tables(db);
    const work:D1PreparedStatement[] = [];
    if (schema.has(messages)) {
        if (mode==='delete') {
            const {matches,ambiguous} = await sentCopies(db,schema,thread);
            // Do not discard the evidence needed to resolve an ambiguous match.
            if (ambiguous) return {remaining:ambiguous+matches.length};
            // Guard against a removed/reused sendbox id between inspection and deletion.
            const encoder = new TextEncoder();
            let chunk:string[] = [], size = 2;
            const flush = () => {
                if (chunk.length) work.push(db.prepare("DELETE FROM sendbox WHERE (id,address,raw) IN (SELECT json_extract(value,'$.id'),json_extract(value,'$.address'),json_extract(value,'$.raw') FROM json_each(?))")
                    .bind('['+chunk.join(',')+']'));
                chunk = [];
                size = 2;
            };
            for (const {id,address,raw} of matches) {
                const item = JSON.stringify({id,address,raw});
                const length = encoder.encode(item).length;
                if (length > 499998) return {remaining:matches.length};
                if (size+length+1 > 500000) flush();
                size += length + (chunk.length ? 1 : 0);
                chunk.push(item);
            }
            flush();
        }
        if (schema.has(assets)) work.push(thread ? db.prepare('DELETE FROM dashboard_dot_assets WHERE nonce IN (SELECT m.nonce FROM dashboard_dot_messages m'+where+')').bind(...args)
            : db.prepare('DELETE FROM dashboard_dot_assets'));
        const sql = mode==='files' ? 'UPDATE dashboard_dot_messages AS m SET original=NULL'+where+' AND m.original IS NOT NULL' :
            'DELETE FROM dashboard_dot_messages AS m'+where;
        work.push(thread ? db.prepare(sql).bind(...args) : db.prepare(sql));
        await db.batch(work);
    }
    const data = await counts(db,schema,thread,seq);
    if (mode==='files') return {remaining:data.originals+data.assets};
    const {matches,ambiguous} = await sentCopies(db,schema,thread);
    return {remaining:data.messages+data.assets+matches.length+ambiguous};
}
