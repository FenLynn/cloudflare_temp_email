import PostalMime, { type Email } from 'postal-mime';
import { legacyLink, migrateLegacy } from './dot-legacy.ts';
import { nextWake } from './dot-window.ts';

export type Pair = { sender:string; peer:string };
export type Letter = {
    seq:number; thread:string; state:string; title:string; created:number; mid:string; nonce:string;
    body?:string; textKey?:string; textSize?:number; legacy?:boolean; replied?:boolean; unread?:boolean;
    archive?:string; bytes?:number; count?:number; expiresAt?:number; cleared?:'expired'|'cleared';
    staged?:{base:string;hashes:string[]};
    queuedAt?:number; forced?:boolean;
    providerId?:string; checkAt?:number;
    // Only the digest of each active download grant is retained.
    links?:{index:number;digest:string}[];
    files?:{name:string;size:number;type:string;linked?:boolean}[]; resultStatus?:string;
};
export type SweepReport = {at:number; threads:number; files:number; orphans:number; freedBytes:number; remaining:number; retryLegacy?:boolean};
export type Catalog = { pair:Pair|null; next:number; messages:Letter[]; lastSweep?:SweepReport };
export type Snapshot = { data:Catalog; etag:string };
export const prefix = 'dot/v2/';
export const indexKey = prefix + 'catalog.json';
export const retention = 5 * 86400000;
export const idleLimit = 180 * 86400000;
// Only message creation/dispatch advances a conversation. Receipt, polling,
// metadata and unrelated catalog changes must never renew its lease.
export function deadlines(messages:Letter[]) {
    const until=new Map<string,number>();
    for (const m of messages) {
        if (!Number.isSafeInteger(m.created) || m.created<=0) throw Error('Invalid Dot timestamp');
        until.set(m.thread,Math.max(until.get(m.thread)||0,m.created+idleLimit));
    }
    return until;
}
export function archiveDeadline(m:Letter) {
    if (!m.archive) return 0;
    const end=(m.queuedAt || m.created)+retention;
    return Math.min(end,m.expiresAt ?? end);
}
export function storedUntil(m:Letter,until:Map<string,number>) {
    return Math.min(until.get(m.thread)!,archiveDeadline(m)||Infinity);
}
export function effectiveMessages(messages:Letter[],now=Date.now()) {
    const until=deadlines(messages);
    return messages.filter(m=>until.get(m.thread)!>now);
}
export const taskKey = /^[a-f0-9]{32}$/;
export const uuid = () => crypto.randomUUID().replaceAll('-','');
export const sizeOf = (s:string) => new TextEncoder().encode(s).length;
export const byThread = (thread:string) => prefix + 't/' + thread + '/';
export const oldKey = (key:string) => /^dot\/v1\/[a-f0-9-]{32,36}$/.test(key);
export const newKey = (key:string) => /^dot\/v2\/t\/[a-f0-9]{32}\/(text|file)\/[a-f0-9]{32}$/.test(key);
export function safeKey(m:Letter, key:string) {
    if (!(m.legacy && oldKey(key)) && !(newKey(key) && key.startsWith(byThread(m.thread)))) throw Error('Invalid archive key');
    return key;
}
export function resultStatus(text:string) {
    if (!text.includes('<<<DOT_RESULT_V1>>>')) return;
    const lines=text.replace(/\r\n?/g,'\n').trim().split('\n');
    if (lines[0]!=='<<<DOT_RESULT_V1>>>' || lines[2]!=='<<<MARKDOWN>>>' || lines[1].length>2048) return;
    const end=lines.indexOf('<<<END_DOT_RESULT>>>',3);
    if (end<4 || lines.slice(3,end).some(l=>l===lines[0]||l===lines[2]) || !lines.slice(3,end).join('\n').trim()) return;
    try {
        const meta=JSON.parse(lines[1]);
        if (meta.format==='markdown' && typeof meta.title==='string' && meta.title.trim() &&
            !/[\x00-\x1f]/.test(meta.title) &&
            ['completed','partial','needs_input','failed'].includes(meta.status)) return meta.status as string;
    } catch { /* Free form mail stays readable. */ }
}
export function plainText(mail:Email) {
    return mail.text?.trim() || (mail.html || '').replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi,'')
        .replace(/<br\s*\/?>|<\/(p|li|div)>/gi,'\n').replace(/<[^>]+>/g,'').replace(/&nbsp;/g,' ')
        .replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&').trim();
}
export async function saveText(bucket:R2Bucket, m:Letter, text:string) {
    if (m.state === 'received') m.resultStatus = resultStatus(text);
    // Most messages need no additional read. Large reports stay out of the poll response.
    if (text.length <= 4096) { m.body = text; return; }
    m.textKey = byThread(m.thread)+'text/'+uuid();
    m.textSize = sizeOf(text);
    if (!await bucket.put(m.textKey,text)) throw Error('Unable to store report');
}
export async function loadText(bucket:R2Bucket,m:Letter) {
    if (!m.textKey) return m.body ?? '';
    const obj = await bucket.get(safeKey(m,m.textKey));
    if (!obj) return '报告正文缺失，请在存储管理中核对残留或重试未完成的清理。';
    return obj.text();
}
export async function saveFile(bucket:R2Bucket,m:Letter,bytes:Uint8Array,count:number,created=m.created) {
    m.archive = byThread(m.thread)+'file/'+uuid();
    m.bytes = bytes.byteLength;
    m.count = count;
    m.expiresAt = created + retention;
    if (!await bucket.put(m.archive,bytes,{customMetadata:{expiresAt:String(m.expiresAt)}})) throw Error('Unable to store files');
}

// R2 conditional writes serialize updates across isolates. A retry never runs a mail transport.
export async function commit(bucket:R2Bucket,snap:Snapshot) {
    const onlyIf = snap.etag ? {etagMatches:snap.etag} : {etagDoesNotMatch:'*'};
    for (let i=0;;i++) {
        try {
            const due=nextWake(snap.data);
            const customMetadata:Record<string,string>={};
            if (due) customMetadata.due=String(due);
            const until=deadlines(snap.data.messages);
            let expiry=Infinity;
            let unread=0,count=0;
            for (const m of snap.data.messages) {
                if (m.unread && m.state==='received') {unread=Math.max(unread,m.seq); count++;}
                expiry=Math.min(expiry,storedUntil(m,until));
            }
            if (unread) customMetadata.unread=unread+'-'+count;
            if (Number.isFinite(expiry)) customMetadata.expiry=String(expiry);
            return await bucket.put(indexKey,JSON.stringify(snap.data),{onlyIf,customMetadata});
        } catch (err) {
            if (i>=2 || !/429|rate.?limit|too many requests/i.test(String(err))) throw err;
            await new Promise(resolve=>setTimeout(resolve,1050));
        }
    }
}
export async function readIndex(bucket:R2Bucket):Promise<Snapshot|null> {
    const obj=await bucket.get(indexKey);
    if (!obj) return null;
    const data=await obj.json<Catalog>();
    if (!Array.isArray(data.messages) || !Number.isSafeInteger(data.next)) throw Error('Invalid Dot index');
    return {data,etag:obj.etag};
}
export async function catalog(db:D1Database,bucket:R2Bucket):Promise<Snapshot> {
    const ready=await readIndex(bucket);
    if (ready) return ready;
    const data:Catalog = {pair:await legacyLink(db),next:1,messages:[]};
    // Import only on first access. Keep the old objects addressable until expiry or explicit deletion.
    await migrateLegacy(db, async row=>{
        const {seq,nonce,thread,state,title,created,mid}=row;
        if (!taskKey.test(thread)) throw Error('Invalid legacy task');
        const m:Letter={seq,nonce,thread,state,title,created,mid,legacy:true};
        let text=row.body;
        if (row.objectKey) {
            if (!oldKey(row.objectKey)) throw Error('Invalid old Dot object key');
            m.archive=row.objectKey;
            m.expiresAt=m.created+retention;
            if (state==='received') {
                const obj=await bucket.get(m.archive);
                if (obj) {
                    const mail=await PostalMime.parse(await obj.arrayBuffer());
                    text=plainText(mail)||text;
                    m.count=mail.attachments.length;
                    m.bytes=obj.size;
                } else {m.bytes=row.bytes||0;}
            } else {
                m.files=row.files || [];
                m.count=m.files.length;
                m.bytes=row.bytes || 0;
            }
        } else if (state==='received' && row.original) {
            const mail=await PostalMime.parse(row.original);
            text=plainText(mail)||text;
                if (mail.attachments.length) await saveFile(bucket,m,new TextEncoder().encode(row.original),mail.attachments.length,m.created);
        }
        await saveText(bucket,m,text);
        data.messages.push(m);
        data.next=Math.max(data.next,m.seq+1);
    });
    data.messages.sort((a,b)=>a.seq-b.seq);
    const written=await commit(bucket,{data,etag:''});
    if (written) return {data,etag:written.etag};
    const winner=await readIndex(bucket);
    if (!winner) throw Error('Index not ready');
    return winner;
}
export async function change<T>(bucket:R2Bucket,snap:Snapshot, mutate:(data:Catalog)=>{result:T;write?:boolean}):Promise<T> {
    for (let attempt=0;attempt<5;attempt++) {
        const {result,write}=mutate(snap.data);
        if (!write || await commit(bucket,snap)) return result;
        const latest=await readIndex(bucket);
        if (!latest) break;
        snap=latest;
    }
    throw Error('Concurrent Dot changes');
}
