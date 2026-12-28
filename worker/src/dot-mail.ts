import PostalMime from 'postal-mime';
import { parseUpload, archiveUpload, type Upload } from './dot-transfer.ts';
import { prepareDotFiles, type DotFile, type DeliveryFile } from './dot-files.ts';
import { catalog, change, indexKey, loadText, plainText, safeKey, saveFile, saveText, taskKey, uuid,
    type Letter, type Pair } from './dot-catalog.ts';

type Delivery = (mail: Pair & { text:string; subject:string; headers:Record<string,string>; attachments?:DeliveryFile[] })=>Promise<void>;
type Query = { original?:number; thread?:string; before?:number; version?:string };
type Command = { id:string; thread:string; text:string; channel:string; files?:DotFile[] };
const messageId = /^<[^<>\s\x00-\x1f\x7f]{1,250}>$/;
const channel = (pair:Pair)=>pair.sender+'>'+pair.peer;
const unavailable = {error:'没有找到唯一的 Dot 发信记录，请核对 Tempmail 已发送中的 dot 邮箱和 Dot 地址。'};

// Discovery reads the existing mailbox only until the first owner-confirmed pair is pinned.
async function discover(db:D1Database,domains:string[]):Promise<Pair|null> {
    const pairs=new Map<string,Pair>();
    for (const domain of domains.slice(0,12)) {
        const sender='dot@'+domain.toLowerCase();
        if (!/^dot@[a-z0-9.-]+$/.test(sender)) continue;
        const rows=await db.prepare("SELECT CASE WHEN json_valid(raw) THEN json_extract(raw,'$.to_mail') END AS recipient FROM sendbox WHERE address=? ORDER BY id DESC LIMIT 100")
            .bind(sender).all<{recipient:string}>();
        for (const row of rows.results) {
            const peer=String(row.recipient||'').trim().toLowerCase();
            if (/^[a-z0-9][a-z0-9.-]{0,29}@(?:[a-z0-9-]{1,63}\.)?dotmail\.com$/.test(peer))
                pairs.set(sender+'>'+peer,{sender,peer});
        }
    }
    return pairs.size===1 ? [...pairs.values()][0] : null;
}

export async function downloadDot(db:D1Database,bucket:R2Bucket|undefined,seq:number,index?:number) {
    if (!bucket || !Number.isSafeInteger(seq) || seq<1) return null;
    const {data}=await catalog(db,bucket);
    const m=data.messages.find(x=>x.seq===seq);
    if (!m?.archive || !m.expiresAt || m.expiresAt<=Date.now()) return null;
    const key=safeKey(m,m.archive);
    if (m.state==='received') return index===undefined ? (await bucket.get(key))?.body??null : null;
    if (index===undefined || !Number.isInteger(index) || index<0 || !m.files?.[index]) return null;
    const offset=m.files.slice(0,index).reduce((n,file)=>n+file.size,0);
    return (await bucket.get(key,{range:{offset,length:m.files[index].size}}))?.body??null;
}

// Old snapshots contain no per-send flags. Only a single outstanding send
// followed by a Dot reply in the same thread can be paired without guessing.
// Keep this a read-only projection; never backfill historical mail on refresh.
function historicalReplies(messages:Letter[]) {
    const open=new Map<string,Letter|null>();
    const answered=new Set<number>();
    for (const m of messages) {
        if (m.replied!==undefined || (m.state!=='received' && (m.state!=='sent' || open.has(m.thread)))) {
            open.set(m.thread,null);
        } else if (m.state==='sent') {
            open.set(m.thread,m);
        } else {
            const send=open.get(m.thread);
            if (!send || send.created>m.created) continue;
            answered.add(send.seq);
            open.delete(m.thread);
        }
    }
    return answered;
}

export async function acceptDotReply(db:D1Database,recipient:string,raw:string|ArrayBuffer,bucket?:R2Bucket) {
    if (!/^dot@/i.test(recipient)) return false;
    if (!bucket) throw Error('Dot archive storage unavailable');
    const snap=await catalog(db,bucket);
    const pair=snap.data.pair;
    if (!pair || pair.sender!==recipient.toLowerCase()) return false;
    // Decode the complete MIME once. The report must survive deletion of the original.
    const mail=await PostalMime.parse(raw);
    if (mail.from?.address?.toLowerCase()!==pair.peer) return false;
    const mid=messageId.test(mail.messageId||'') ? mail.messageId! : '';
    const nonce='mail:'+(mid||uuid());
    if (snap.data.messages.some(m=>m.nonce===nonce)) return true;
    const refs=[mail.inReplyTo,...(mail.references||'').split(/\s+/).reverse()]
        .filter((value):value is string=>!!value && messageId.test(value)).slice(0,12);
    const subject=(mail.subject||'').replace(/\s+/g,' ').trim();
    const tag=subject.match(/\[Dot-([a-f0-9]{16})\]/i)?.[1]?.toLowerCase();
    const reference=refs.map(ref=>snap.data.messages.find(m=>m.mid===ref)).find(Boolean);
    let parent=reference;
    if (!parent && tag) {
        const hits=snap.data.messages.filter(m=>m.thread.startsWith(tag));
        if (new Set(hits.map(m=>m.thread)).size===1) parent=hits[0];
    }
    const m:Letter={seq:0,nonce,thread:parent?.thread||uuid(),title:parent?.title||subject.slice(0,60)||'Dot 来信',
        state:'received',mid,created:Date.now()};
    const text=plainText(mail);
    await saveText(bucket,m,text || (mail.attachments.length ? '' : '邮件没有可显示的正文'));
    if (mail.attachments.length) {
        const bytes=typeof raw==='string'?new TextEncoder().encode(raw):new Uint8Array(raw);
        // Reuse the in-memory MIME parts. No extra objects, reads or decoding on chat refresh.
        m.files=mail.attachments.slice(0,32).map(({filename,mimeType,content})=>{
            const name=(filename||'').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'_').trim();
            return {name:name.length>240?name.slice(0,205)+'…'+name.slice(-32):name,
                type:(mimeType||'').slice(0,100),size:typeof content==='string'?new TextEncoder().encode(content).length:content.byteLength};
        });
        await saveFile(bucket,m,bytes,mail.attachments.length);
    }
    const added=await change(bucket,snap,data=>{
        if (data.messages.some(x=>x.nonce===nonce)) return {result:false};
        if (parent && !data.messages.some(x=>x.thread===parent.thread)) return {result:false};
        // Only an actual Dot reply confirms a send. A subject alone cannot
        // distinguish multiple unanswered messages in the same conversation.
        if (parent) {
            const history=data.messages.filter(x=>x.thread===m.thread);
            const answered=historicalReplies(history);
            const candidates=history.filter(x=>x.state!=='received' && !x.replied && !answered.has(x.seq));
            // A References chain may contain an older task message even when
            // the immediate reply target was rewritten by the transport.
            const match=reference ? candidates.find(x=>x.seq===reference.seq && x.mid===refs[0])
                : candidates.length===1 ? candidates[0] : undefined;
            if (match) match.replied=true;
        }
        m.seq=data.next++;
        data.messages.push(m);
        return {result:true,write:true};
    });
    if (!added) {
        const keys=[m.archive,m.textKey].filter((k):k is string=>!!k);
        if (keys.length) await bucket.delete(keys);
    }
    return true;
}

export async function readDot(db:D1Database,domains:string[],input:Query,bucket?:R2Bucket) {
    if (!bucket) return {error:'Dot 存储暂不可用'};
    if (input.thread && !taskKey.test(input.thread)) return {error:'任务编号无效'};
    if (input.version && !input.before && !input.original && (await bucket.head(indexKey))?.etag===input.version)
        return {unchanged:true};
    const {data,etag}=await catalog(db,bucket);
    const pair=data.pair||await discover(db,domains);
    if (!pair) return unavailable;
    if (input.original) {
        const stream=await downloadDot(db,bucket,input.original);
        return stream ? {original:await new Response(stream).text()} : {error:'原邮件不可用或已过期'};
    }
    const answered=historicalReplies(data.messages);
    const replied=(m:Letter)=>m.replied ?? answered.has(m.seq);
    const latest=new Map<string,{last:Letter;pendingCount:number;pendingSinceLatest:number;unresolvedCount:number}>();
    // Reuse this catalog scan. Uploads may complete out of creation order.
    const recentSends:{at:number;confirmed:boolean}[]=[];
    for (const m of data.messages) {
        // Summarize the whole thread, even when the last reply answers an earlier send.
        const task=latest.get(m.thread) ?? {last:m,pendingCount:0,pendingSinceLatest:0,unresolvedCount:0};
        task.last=m;
        latest.set(m.thread,task);
        if (m.state==='received') continue;
        const confirmed=replied(m);
        if (!confirmed && m.state==='sent') {
            task.pendingCount++;
            task.pendingSinceLatest=Math.max(task.pendingSinceLatest,m.created);
        } else if (!confirmed && (m.state==='pending' || m.state==='unknown')) {
            task.unresolvedCount++;
        }
        if (m.state!=='sent' && !confirmed) continue;
        const entry={at:m.created,confirmed};
        if (!recentSends.length || entry.at>=recentSends[0].at) recentSends.unshift(entry);
        else if (recentSends.length<2 || entry.at>=recentSends[1].at) recentSends[1]=entry;
        if (recentSends.length>2) recentSends.pop();
    }
    const recentSentAt=recentSends.map(x=>x.at);
    const threads=Array.from(latest.values(),({last:{thread,title,state,created,seq,resultStatus},...counts})=>
        ({thread,title,state,created,seq,resultStatus,...counts})).sort((a,b)=>b.seq-a.seq);
    const active=input.thread===undefined ? threads[0]?.thread||'' : latest.has(input.thread) ? input.thread : '';
    const all=data.messages.filter(m=>m.thread===active && (!input.before || m.seq<input.before));
    // Keep large reports intact; use the existing "earlier" cursor for the next batch.
    let cost=0, start=all.length;
    while (start>0 && all.length-start<40) {
        cost+=all[start-1].textSize||0;
        if (start<all.length && cost>12*1024*1024) break;
        start--;
    }
    const recent=all.slice(start);
    const messages=[];
    for (const m of recent) {
        const incoming=m.state==='received';
        const live=m.archive && m.expiresAt && m.expiresAt>Date.now();
        messages.push({seq:m.seq,thread:m.thread,state:m.state,created:m.created,body:await loadText(bucket,m),
            requestId:incoming?undefined:m.nonce,replied:incoming?undefined:replied(m),resultStatus:m.resultStatus,hasOriginal:!!(incoming&&live),
            archiveBytes:live?m.bytes:undefined,fileCount:live?m.count:undefined,files:live?m.files:undefined,expiresAt:m.expiresAt,
            fileState:live?'available':m.archive?'expired':m.cleared});
    }
    return {channel:channel(pair),active,threads,messages,recentSentAt,recentSends,older:all.length>recent.length,version:etag,
        fileAccess:true,attachmentsEnabled:true,linkOnly:true,storageEnabled:true,retentionDays:5};
}

export async function sendDotUpload(db:D1Database,domains:string[],stream:ReadableStream<Uint8Array>,
    length:number, base:string, deliver:Delivery,bucket?:R2Bucket,trial?:string[]) {
    const reader=stream.getReader();
    try {
        let upload:Upload;
        try { upload=await parseUpload(reader,length); }
        catch { return {error:'附件清单无效或不完整，未发送'}; }
        return await sendDot(db,domains,upload.command,deliver,bucket,{upload,base,trial});
    } finally {
        await reader.cancel().catch(()=>{});
    }
}

export async function sendDot(db:D1Database,domains:string[],input:Command,deliver:Delivery,bucket?:R2Bucket,
    transfer?:{upload:Upload;base:string;trial?:string[]}) {
    if (!bucket) return {error:'存储暂不可用，未发送'};
    if (!taskKey.test(input.id) || (input.thread && !taskKey.test(input.thread)) || typeof input.text!=='string' ||
        (!input.text.trim()&&!input.files?.length&&!transfer) || input.text.length>12000 || input.text.includes('\0'))
        return {error:'请检查任务内容'};
    let upload:ReturnType<typeof prepareDotFiles>|undefined;
    if (input.files!==undefined) {
        try { upload=prepareDotFiles(input.files); }
        catch (e) { return {error:(e as Error).message}; }
    }
    const snap=await catalog(db,bucket);
    const pair=snap.data.pair||await discover(db,domains);
    if (!pair || channel(pair)!==input.channel || !domains.includes(pair.sender.split('@')[1])) return unavailable;
    const parent=input.thread ? snap.data.messages.findLast(m=>m.thread===input.thread) : undefined;
    if (input.thread&&!parent) return {error:'任务不存在，请刷新'};
    const thread=parent?.thread||input.id;
    const title=parent?.title||Array.from(input.text.trim().replace(/\s+/g,' ')||upload?.files[0].name||transfer?.upload.files[0].name||'附件').slice(0,40).join('');
    const subject=(parent?'Re: ':'')+'[Dot-'+thread.slice(0,16)+'] '+title.replace(/[\x00-\x1f\x7f]/g,' ');
    const mid='<dot-'+input.id+'@'+pair.sender.split('@')[1]+'>';
    const headers:Record<string,string>={'Message-ID':mid};
    if (parent?.mid&&messageId.test(parent.mid)) {
        headers['In-Reply-To']=parent.mid;
        headers.References=parent.mid;
    }
    const m:Letter={seq:0,nonce:input.id,thread,title,state:'pending',mid,created:Date.now(),replied:false};
    const previous=snap.data.messages.find(x=>x.nonce===m.nonce);
    if (previous) return previous.thread===thread && await loadText(bucket,previous)===input.text
        ? {thread,state:previous.state} : {error:'消息编号已使用，请刷新'};
    if (snap.data.messages.filter(x=>x.created>m.created-60000 && x.state!=='received').length>=10)
        return {error:'发送较频繁，请稍后再试'};
    let extra='';
    try {
        await saveText(bucket,m,input.text);
        if (transfer) {
            extra=await archiveUpload(bucket,m,transfer.upload,transfer.base,transfer.trial);
        } else if (upload) {
            m.files=upload.files;
            await saveFile(bucket,m,upload.bytes,upload.files.length);
        }
    } catch {
        const keys=[m.archive,m.textKey].filter((k):k is string=>!!k);
        if (keys.length) await bucket.delete(keys).catch(()=>{});
        return {error:'保存失败，未发送，请重试'};
    }
    // Upload time is not part of the estimated 60-minute window.
    m.created=Date.now();
    // Claim before handing the message to the provider. Never replay the send on a lost response.
    const claimed=await change(bucket,snap,data=>{
        if ((data.pair && channel(data.pair)!==input.channel) || data.messages.some(x=>x.nonce===m.nonce) ||
            (parent && !data.messages.some(x=>x.thread===thread))) return {result:false};
        data.pair=pair;
        m.seq=data.next++;
        data.messages.push(m);
        return {result:true,write:true};
    });
    if (!claimed) {
        const keys=[m.archive,m.textKey].filter((k):k is string=>!!k);
        if (keys.length) await bucket.delete(keys);
        return {error:'消息已处理或会话有变化，请刷新'};
    }
    let state='unknown';
    try {
        await deliver({sender:pair.sender,peer:pair.peer,subject,headers,text:(input.text||'请查看附件。')+extra,attachments:upload?.delivery});
        state='sent';
    } catch { /* The provider may have accepted the message. Do not retry. */ }
    await change(bucket,await catalog(db,bucket),data=>{
        const item=data.messages.find(x=>x.seq===m.seq && x.nonce===m.nonce);
        if (item) item.state=state;
        return {result:null,write:!!item};
    });
    return {thread,state};
}
