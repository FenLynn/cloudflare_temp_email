import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { byThread, readIndex, retention, safeKey, uuid, type Letter } from './dot-catalog.ts';
import { fileType, type DeliveryFile } from './dot-files.ts';

const directLimit = 10 * 1024 * 1024;
const digest = (value:string) => createHash('sha256').update(value).digest('hex');

// One bounded UTF-8 manifest followed by concatenated, unencoded file bytes.
// The browser has no control over recipients, storage keys, grants or URL origin.
export async function parseUpload(reader:ReadableStreamDefaultReader<Uint8Array>, length:number) {
    if (!Number.isSafeInteger(length) || length<2 || length>65536) throw Error('无效的附件清单');
    const head = new Uint8Array(length);
    let first = new Uint8Array(0) as Uint8Array;
    for (let pos=0; pos<length;) {
        const {value,done}=await reader.read();
        if (done) throw Error('附件清单不完整');
        const n=Math.min(value.length,length-pos);
        head.set(value.subarray(0,n),pos);
        pos+=n;
        first=value.subarray(n);
    }
    const meta=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(head));
    if (!meta || Object.keys(meta).some(k=>!['thread','text','id','channel','items'].includes(k)) ||
        !['thread','text','id','channel'].every(k=>typeof meta[k]==='string') ||
        !Array.isArray(meta.items) || !meta.items.length || meta.items.length>10) throw Error('无效的附件参数');
    let direct=0, total=0;
    const files=meta.items.map((item:{name:string;size:number})=>{
        if (!item || Object.keys(item).some(k=>k!=='name' && k!=='size') ||
            !Number.isSafeInteger(item.size) || item.size<1 || (total+=item.size)>100000000)
            throw Error('附件总量超出限制');
        const linked=direct+item.size>directLimit;
        if (!linked) direct+=item.size;
        return {name:item.name,size:item.size,type:fileType(item),linked};
    }) as NonNullable<Letter['files']>;
    const {id,thread,channel,text}=meta;
    return {command:{id,thread,channel,text},files,total,reader,first};
}
export type Upload = Awaited<ReturnType<typeof parseUpload>>;

// Stream directly to the existing archive. Only the bounded MIME attachments
// are buffered. A rejected or truncated stream cannot reach the sender.
export async function archiveUpload(bucket:R2Bucket,m:Letter,u:Upload,base:string,trial?:string[]) {
    m.archive=byThread(m.thread)+'file/'+uuid();
    m.files=u.files;
    m.count=u.files.length;
    m.expiresAt=m.created+retention;
    m.bytes=u.total;
    const delivery:DeliveryFile[]=[], lines:string[]=[];
    const stream=new FixedLengthStream(u.total);
    const writer=stream.writable.getWriter();
    const stored=bucket.put(m.archive,stream.readable);
    const pump=async()=>{
        let chunk=u.first;
        for (const [index,file] of u.files.entries()) {
            const hash=createHash('sha256');
            const direct=file.linked ? null : Buffer.alloc(file.size);
            for (let pos=0;pos<file.size;) {
                if (!chunk.length) {
                    const next=await u.reader.read();
                    if (next.done) throw Error('Incomplete upload');
                    chunk=next.value;
                }
                const part=chunk.subarray(0,file.size-pos);
                chunk=chunk.subarray(part.length);
                pos+=part.length;
                hash.update(part);
                direct?.set(part,pos-part.length);
                await writer.write(part);
            }
            const sha=hash.digest('hex');
            if (trial && (u.files.length!==1 || !trial.includes(sha))) throw Error('Unexpected trial PDF');
            if (direct) {
                delivery.push({filename:file.name,mimeType:file.type,content:direct.toString('base64')});
            } else {
                const ticket=randomBytes(32).toString('hex');
                (m.links??=[]).push({index,digest:digest(ticket)});
                lines.push(JSON.stringify(file.name)+' ('+file.size+' bytes)\nSHA-256: '+sha+'\n'+base+ticket);
            }
        }
        if (chunk.length || !(await u.reader.read()).done) throw Error('Unexpected extra data');
        await writer.close();
    };
    try {
        const [object]=await Promise.all([stored,pump()]);
        if (object?.size!==u.total) throw Error('Archive mismatch');
    } catch (e) {
        await writer.abort(e).catch(()=>{});
        await stored.catch(()=>{});
        throw e;
    }
    const extra=lines.length ? '\n\n临时附件，截止 '+new Date(m.expiresAt).toISOString()+
        '。请直接下载并核对字节数及 SHA-256，无法获取时说明原因。不要回显、转发链接或交给搜索引擎。\n'+lines.join('\n\n') : '';
    return {delivery,extra};
}

// No mailbox enumeration, legacy lookup, account secrets, or inbox reads.
export async function readSharedFile(bucket:R2Bucket|undefined,ticket:string,head:boolean) {
    if (!bucket || !/^[a-f0-9]{64}$/.test(ticket)) return null;
    const hash=digest(ticket);
    const snap=await readIndex(bucket);
    const m=snap?.data.messages.find(item=>item.links?.some(l=>l.digest===hash));
    if (!m?.archive || !m.expiresAt || m.expiresAt<=Date.now() || m.state==='received' || m.legacy) return null;
    const index=m.links!.find(l=>l.digest===hash)!.index;
    const file=m.files?.[index];
    if (!file?.linked || !Number.isSafeInteger(index) || index<0) return null;
    const key=safeKey(m,m.archive);
    const offset=m.files!.slice(0,index).reduce((n,f)=>n+f.size,0);
    const range={offset,length:file.size};
    const obj=head ? await bucket.head(key) : await bucket.get(key,{range});
    if (!obj || obj.size!==m.bytes) return null;
    return new Response(head?null:(obj as R2ObjectBody).body,{headers:{
        'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(file.name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16)),
        'Content-Length':String(file.size),'Content-Type':'application/octet-stream',
    }});
}
