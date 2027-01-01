import PostalMime from 'postal-mime';
import { archiveDeadline, effectiveMessages, idleLimit } from './dot-catalog.ts';
import { notices } from './dot-notices.ts';
import { parseUpload, archiveUpload, activateLinks, type Upload } from './dot-transfer.ts';
import { attempted, estimates, queueTime, slots, windowMs } from './dot-window.ts';
import { prepareDotFiles, type DotFile, type DeliveryFile } from './dot-files.ts';
import { catalog, change, indexKey, loadText, plainText, safeKey, saveFile, saveText, taskKey, uuid,
    readIndex, type Letter, type Pair, type Catalog, type Snapshot } from './dot-catalog.ts';

type Delivery = (mail: Pair & { text:string; subject:string; headers:Record<string,string>; attachments?:DeliveryFile[] })=>Promise<void|string>;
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
    if (!m?.archive || archiveDeadline(m)<=Date.now()) return null;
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
        if (m.state!=='received' && !attempted(m)) continue;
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
    const live=effectiveMessages(snap.data.messages);
    const reference=refs.map(ref=>live.find(m=>m.mid===ref && (attempted(m)||m.state==='received'))).find(Boolean);
    let parent=reference;
    if (!parent && tag) {
        const hits=live.filter(m=>m.thread.startsWith(tag) && (attempted(m)||m.state==='received'));
        if (new Set(hits.map(m=>m.thread)).size===1) parent=hits[0];
    }
    const m:Letter={seq:0,nonce,thread:parent?.thread||uuid(),title:parent?.title||subject.slice(0,60)||'Dot 来信',
        state:'received',unread:true,mid,created:Date.now()};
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
            const candidates=history.filter(x=>attempted(x) && !x.replied && !answered.has(x.seq));
            // A References chain may contain an older task message even when
            // the immediate reply target was rewritten by the transport.
            const match=reference ? candidates.find(x=>x.seq===reference.seq && x.mid===refs[0])
                : candidates.length===1 ? candidates[0] : undefined;
            if (match) {
                match.replied=true;
                delete match.checkAt;
                delete match.providerId;
            }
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
    if (input.version && !input.before && !input.original) {
        const head=await bucket.head(indexKey);
        if (head?.etag===input.version && Number(head.customMetadata?.expiry)>Date.now()) return {unchanged:true};
    }
    const {data:stored,etag}=await catalog(db,bucket);
    const data={...stored,messages:effectiveMessages(stored.messages)};
    const pair=data.pair||await discover(db,domains);
    if (!pair) return unavailable;
    if (input.original) {
        const stream=await downloadDot(db,bucket,input.original);
        return stream ? {original:await new Response(stream).text()} : {error:'原邮件不可用或已过期'};
    }
    const answered=historicalReplies(data.messages);
    const replied=(m:Letter)=>m.replied ?? answered.has(m.seq);
    const times=estimates(data);
    const latest=new Map<string,{last:Letter;pendingCount:number;pendingSinceLatest:number;unresolvedCount:number;queuedCount:number}>();
    // Reuse this catalog scan. Uploads may complete out of creation order.
    const recentSends:{at:number;confirmed:boolean}[]=[];
    for (const m of data.messages) {
        // Summarize the whole thread, even when the last reply answers an earlier send.
        const task=latest.get(m.thread) ?? {last:m,pendingCount:0,pendingSinceLatest:0,unresolvedCount:0,queuedCount:0};
        task.last=m;
        latest.set(m.thread,task);
        if (m.state==='queued') task.queuedCount++;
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
    const unread=new Map(notices(data).map(n=>[n.thread,n]));
    const threads=Array.from(latest.values(),({last:{thread,title,state,created,seq,resultStatus},...counts})=>
        ({thread,title,state,created,seq,resultStatus,...counts,unread:unread.get(thread)?.count||0,
            firstUnread:unread.get(thread)?.first})).sort((a,b)=>b.seq-a.seq);
    const active=input.thread===undefined ? threads[0]?.thread||'' : latest.has(input.thread) ? input.thread : '';
    // Receipt and sweep bookkeeping also change the ETag. Only discarded archives
    // need to invalidate an open preview or an older page of this conversation.
    const selected=data.messages.filter(m=>m.thread===active);
    const clearedFiles=selected.filter(m=>m.cleared || (m.archive && archiveDeadline(m)<=Date.now())).length;
    const all=input.before ? selected.filter(m=>m.seq<input.before!) : selected;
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
        const live=m.archive && archiveDeadline(m)>Date.now();
        messages.push({seq:m.seq,thread:m.thread,state:m.state,created:m.created,body:await loadText(bucket,m),
            due:times.get(m.seq),forced:m.forced,unread:m.unread===true,
            requestId:incoming?undefined:m.nonce,replied:incoming?undefined:replied(m),resultStatus:m.resultStatus,hasOriginal:!!(incoming&&live),
            archiveBytes:live?m.bytes:undefined,fileCount:live?m.count:undefined,files:live?m.files:undefined,expiresAt:live?archiveDeadline(m):m.expiresAt,
            fileState:live?'available':m.archive?'expired':m.cleared});
    }
    return {channel:channel(pair),active,threads,messages,recentSentAt,recentSends,older:all.length>recent.length,version:etag,clearedFiles,
        queueCount:times.size,windowMs,reservations:data.messages.filter(m=>attempted(m) && m.created>Date.now()-windowMs)
            .map(m=>({at:m.created,confirmed:replied(m)})).sort((a,b)=>b.at-a.at).slice(0,2),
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
    if (input.thread && (!parent || !effectiveMessages(snap.data.messages).some(m=>m.thread===input.thread)))
        return {error:'任务已到期或不存在，请刷新'};
    const thread=parent?.thread||input.id;
    const title=parent?.title||Array.from(input.text.trim().replace(/\s+/g,' ')||upload?.files[0].name||transfer?.upload.files[0].name||'附件').slice(0,40).join('');
    const mid='<dot-'+input.id+'@'+pair.sender.split('@')[1]+'>';
    const m:Letter={seq:0,nonce:input.id,thread,title,state:'pending',mid,created:Date.now(),replied:false};
    const previous=snap.data.messages.find(x=>x.nonce===m.nonce);
    if (previous) return previous.thread===thread && await loadText(bucket,previous)===input.text
        ? {thread,state:previous.state} : {error:'消息编号已使用，请刷新'};
    if (snap.data.messages.filter(x=>x.created>m.created-60000 && x.state!=='received').length>=10)
        return {error:'发送较频繁，请稍后再试'};
    try {
        await saveText(bucket,m,input.text);
        if (transfer) {
            await archiveUpload(bucket,m,transfer.upload,transfer.base,transfer.trial);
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
    // Claim before handing the message to the provider. Never replay the send on a lost response.
    const claimed=await change<Claim|null>(bucket,snap,data=>{
        if ((data.pair && channel(data.pair)!==input.channel) || data.messages.some(x=>x.nonce===m.nonce) ||
            (parent && !effectiveMessages(data.messages).some(x=>x.thread===thread))) return {result:null};
        data.pair=pair;
        const item={...m,seq:data.next++,created:Date.now()};
        const {second}=slots(data);
        const wait=data.messages.some(x=>x.state==='queued') || (second && second+windowMs>item.created);
        // Legacy inline files are disabled at the public RPC boundary.
        if (wait && upload) return {result:null};
        data.messages.push(item);
        if (wait) {
            item.state='queued';
            item.queuedAt=item.created;
            return {result:{item,extra:'',due:estimates(data).get(item.seq)},write:true};
        }
        return {result:claim(data,item),write:true};
    });
    if (!claimed) {
        const keys=[m.archive,m.textKey].filter((k):k is string=>!!k);
        if (keys.length) await bucket.delete(keys);
        return {error:'消息已处理或会话有变化，请刷新'};
    }
    if (claimed.item.state==='queued') return {thread,state:'queued',due:claimed.due};
    return submit(bucket,pair,claimed,input.text,deliver,upload?.delivery);
}

type Claim={item:Letter;extra:string;parent?:Letter;due?:number};
function claim(data:Catalog,item:Letter):Claim {
    // A queued predecessor has no transport Message-ID yet. Rebuild the
    // reference at dispatch, including replies that arrived while waiting.
    const parent=data.messages.findLast(x=>x.thread===item.thread && x.seq!==item.seq &&
        (x.state==='received' || attempted(x)));
    item.state='pending';
    item.created=Date.now();
    return {item,parent,extra:activateLinks(item)};
}

async function submit(bucket:R2Bucket,pair:Pair,{item:m,parent,extra}:Claim,text:string,deliver:Delivery,attachments?:DeliveryFile[]) {
    const {thread,title,mid}=m;
    const subject=(parent?'Re: ':'')+'[Dot-'+thread.slice(0,16)+'] '+title.replace(/[\x00-\x1f\x7f]/g,' ');
    const headers:Record<string,string>={'Message-ID':mid};
    if (parent?.mid && messageId.test(parent.mid)) {
        headers['In-Reply-To']=parent.mid;
        headers.References=parent.mid;
    }
    let state='unknown', providerId:string|undefined;
    try {
        const id=await deliver({sender:pair.sender,peer:pair.peer,subject,headers,text:(text||'请查看附件。')+extra,attachments});
        if (typeof id==='string' && id) providerId=id;
        state='sent';
    } catch { /* The provider may have accepted the message. Do not retry. */ }
    const snapshot=await readIndex(bucket);
    if (!snapshot) throw Error('Missing catalog');
    await change(bucket,snapshot,data=>{
        const item=data.messages.find(x=>x.seq===m.seq && x.nonce===m.nonce);
        if (item) {
            item.state=state;
            if (providerId && !item.replied) {
                item.providerId=providerId;
                item.checkAt=m.created+120000;
            }
        }
        return {result:null,write:!!item};
    });
    return {thread,state};
}

type Control={action:'force'|'cancel';id:string;thread:string};
const stale={error:'这条消息已处理或已移除，请刷新核对'};

export async function controlDotQueue(bucket:R2Bucket,domains:string[],deliver:Delivery,cmd:Control) {
    if (!cmd || !['force','cancel'].includes(cmd.action) || !taskKey.test(cmd.id) || !taskKey.test(cmd.thread)) return stale;
    const snap=await readIndex(bucket);
    if (!snap) return stale;
    const target=(x:Letter)=>x.state==='queued' && x.thread===cmd.thread && x.nonce===cmd.id;
    const row=snap.data.messages.find(target);
    if (!row) return stale;
    if (cmd.action==='force') return dispatch(bucket,snap,row,domains,deliver,true);
    const keys=[row.archive,row.textKey].filter((k):k is string=>!!k).map(k=>safeKey(row,k));
    const removed=await change(bucket,snap,data=>{
        const i=data.messages.findIndex(target);
        if (i<0 || data.messages[i].seq!==row.seq) return {result:false};
        data.messages.splice(i,1);
        return {result:true,write:true};
    });
    if (!removed) return stale;
    if (keys.length) {
        try {
            await bucket.delete(keys);
            for (const k of keys) if (await bucket.head(k)) throw Error('Residual');
        } catch { return {error:'排队已取消，请在存储管理中核对残留'}; }
    }
    return {thread:row.thread,state:'cancelled'};
}

async function dispatch(bucket:R2Bucket,snap:Snapshot,row:Letter,domains:string[],deliver:Delivery,force=false) {
    const pair=snap.data.pair;
    if (!pair || !domains.includes(pair.sender.split('@')[1])) return {error:'发信配置已变化'};
    const expired=(m:Letter)=>m.created+idleLimit<=Date.now() || (!!m.archive && archiveDeadline(m)<=Date.now());
    const body=row.textKey && !expired(row) ? await bucket.get(safeKey(row,row.textKey)) : null;
    const text=body ? await body.text() : row.body;
    const missing=expired(row) || typeof text!=='string' || (row.textKey && body?.size!==row.textSize) ||
        (row.archive && (!row.staged || (await bucket.head(safeKey(row,row.archive)))?.size!==row.bytes));
    const result=await change<Claim|null>(bucket,snap,data=>{
        const m=data.messages.find(x=>x.seq===row.seq && x.nonce===row.nonce && x.thread===row.thread);
        if (!m || m.state!=='queued' || !data.pair || channel(data.pair)!==channel(pair)) return {result:null};
        if (!force && (data.messages.find(x=>x.state==='queued')!==m || queueTime(data)>Date.now())) return {result:null};
        if (missing || expired(m)) {
            m.state='incomplete';
            delete m.staged;
            if (m.archive) m.expiresAt=Date.now();
            return {result:null,write:true};
        }
        if (force) m.forced=true;
        return {result:claim(data,m),write:true};
    });
    if (!result) return expired(row) ? {error:'正文或附件已到期，已停止发送'} :
        missing ? {error:'正文或附件不完整，已停止发送'} : stale;
    return submit(bucket,pair,result,text!,deliver);
}

// A bounded post-send bounce check. Never infer delivery from lack of feedback.
type Check=(sender:string,id:string)=>Promise<string>;
async function checkDelivery(bucket:R2Bucket,snap:Snapshot,check:Check) {
    const row=snap.data.messages.find(m=>!m.replied && m.providerId && m.checkAt && m.checkAt<=Date.now());
    if (!row || !snap.data.pair) return snap;
    const event=await check(snap.data.pair.sender,row.providerId!).catch(()=>'');
    await change(bucket,snap,data=>{
        const m=data.messages.find(x=>x.seq===row.seq && x.providerId===row.providerId);
        if (!m || m.replied || m.state!=='sent' || m.checkAt!==row.checkAt) return {result:null};
        if (['bounced','failed','suppressed','canceled'].includes(event)) {
            m.state='bounced';
            delete m.links;
        } else if (['sent','queued','delivery_delayed'].includes(event) && Date.now()<m.created+900000) {
            m.checkAt=m.created+900000;
            return {result:null,write:true};
        }
        delete m.providerId;
        delete m.checkAt;
        return {result:null,write:true};
    });
    return readIndex(bucket);
}

export async function runDueDot(bucket:R2Bucket,domains:string[],deliver:Delivery,check:Check=async()=>'') {
    const due=Number((await bucket.head(indexKey))?.customMetadata?.due);
    if (!due || due>Date.now()) return;
    const snap=await readIndex(bucket);
    if (!snap) return;
    const current=await checkDelivery(bucket,snap,check);
    if (!current || queueTime(current.data)>Date.now()) return;
    const item=current.data.messages.find(x=>x.state==='queued');
    if (item) await dispatch(bucket,current,item,domains,deliver);
}
