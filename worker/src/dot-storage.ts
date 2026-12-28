import { byThread, catalog, commit, indexKey, newKey, oldKey, readIndex, safeKey, sizeOf, taskKey,
    type Letter, type Snapshot } from './dot-catalog.ts';
import { clearLegacy, clearAllLegacy, clearLegacyFiles, inspectLegacy } from './dot-legacy.ts';

type Action = 'storage'|'clearFiles'|'clearAllFiles'|'deleteThread'|'deleteAll'|'cleanOrphans';
type Command = {action:Action;thread?:string;seq?:number;confirm?:boolean;version?:string};
type Objects = Map<string,R2Object>;
const changed = {error:'存储内容已变化，请重新检查后确认'};
const incomplete = {error:'清理未能全部核验，请重新打开存储管理检查并重试'};
const keys = (m:Letter) => [m.archive,m.textKey].filter((k):k is string=>!!k).map(k=>safeKey(m,k));
const sum = (items:R2Object[]) => items.reduce((total,x)=>total+x.size,0);

async function objects(bucket:R2Bucket) {
    const found:Objects=new Map();
    let cursor:string|undefined;
    do {
        const page:R2Objects=await bucket.list({prefix:'dot/',limit:1000,cursor});
        for (const obj of page.objects) {
            if (newKey(obj.key)||oldKey(obj.key)||obj.key===indexKey) found.set(obj.key,obj);
        }
        cursor=page.truncated?page.cursor:undefined;
    } while (cursor);
    return found;
}
function unused(snap:Snapshot,found:Objects) {
    const attached=new Set(snap.data.messages.flatMap(keys));
    return [...found.values()].filter(obj=>obj.key!==indexKey && !attached.has(obj.key));
}
function inspect(snap:Snapshot,found:Objects) {
    const groups=new Map<string,{thread:string;title:string;messages:number;bytes:number;textBytes:number;fileBytes:number;files:number}>();
    let fileBytes=0, files=0, missing=0;
    for (const m of snap.data.messages) {
        const group=groups.get(m.thread) || {thread:m.thread,title:m.title,messages:0,bytes:0,textBytes:0,fileBytes:0,files:0};
        group.messages++;
        const f=m.archive ? found.get(m.archive) : null;
        const body=m.textKey ? found.get(m.textKey) : null;
        if (m.archive && !f) missing++;
        if (m.textKey && !body) missing++;
        group.textBytes+=sizeOf(JSON.stringify(m))+(body?.size||0);
        if (f) {
            group.files+=m.count??1;
            files+=m.count??1;
            group.fileBytes+=f.size;
            fileBytes+=f.size;
        }
        group.bytes=group.textBytes+group.fileBytes;
        groups.set(m.thread,group);
    }
    const orphanList=unused(snap,found);
    const orphanBytes=sum(orphanList);
    const bytes=sum([...found.values()]);
    return {threads:[...groups.values()].sort((a,b)=>b.bytes-a.bytes),messages:snap.data.messages.length,
        textBytes:bytes-fileBytes-orphanBytes,files,fileBytes,bytes,orphans:orphanList.length,
        orphanBytes,missing,version:snap.etag,retentionDays:5};
}

async function erase(bucket:R2Bucket,list:string[]) {
    for (let i=0;i<list.length;i+=500) await bucket.delete(list.slice(i,i+500));
}

// Files are written before their catalog claim. Never sweep a concurrent upload.
function stale(obj:R2Object) {
    return obj.uploaded.getTime()<Date.now()-10*60*1000;
}
async function sweep(bucket:R2Bucket,snap:Snapshot,found:Objects) {
    const candidates=unused(snap,found).filter(stale);
    if ((await bucket.head(indexKey))?.etag!==snap.etag) return changed;
    await erase(bucket,candidates.map(o=>o.key));
    const after=await objects(bucket);
    if (after.get(indexKey)?.etag!==snap.etag) return changed;
    const remaining=unused(snap,after).length;
    if (remaining) return {error:'仍有未关联文件，可能有上传正在进行，请稍后复查',remaining};
    return {verified:true,remaining:0,removedMessages:0,removedFiles:candidates.length,freedBytes:sum(candidates)};
}

function forgetFile(m:Letter,expired:boolean) {
    delete m.staged;
    if (m.archive) m.cleared=expired?'expired':'cleared';
    delete m.archive;
    delete m.links;
    delete m.files;
    delete m.expiresAt;
    delete m.count;
    delete m.bytes;
}

// Delete the backing objects first; preserve references on failure so an interrupted
// operation is visible and retryable. A successful delete leaves no per-task tombstone.
async function remove(db:D1Database,bucket:R2Bucket,snap:Snapshot,cmd:Command,expired=false) {
    const deleting=cmd.action==='deleteThread'||cmd.action==='deleteAll';
    const all=cmd.action==='deleteAll'||cmd.action==='clearAllFiles';
    if (all && !expired && cmd.version!==snap.etag) return changed;
    const target=(m:Letter)=> (all||m.thread===cmd.thread) && (cmd.seq===undefined||cmd.seq===m.seq) &&
        (!expired || !!(m.expiresAt && m.expiresAt<=Date.now()));
    const rows=snap.data.messages.filter(target);
    if (!all && !rows.length) return {error:'找不到指定消息或对话，请刷新'};
    if (rows.some(m=>m.state==='pending' && m.created>Date.now()-120000)) return {error:'有消息正在发送，请稍后再试'};
    const removedFiles=rows.reduce((n,m)=>n+(m.archive?(m.count??1):0),0);
    const before=await objects(bucket);
    if (before.get(indexKey)?.etag!==snap.etag) return changed;
    const related=new Set<string>();
    for (const m of rows) {
        if (m.archive) related.add(safeKey(m,m.archive));
        if (deleting && m.textKey) related.add(safeKey(m,m.textKey));
    }
    // Catch files with no surviving index entry as well as files with missing content.
    const inScope=(key:string)=>deleting && (all ? newKey(key)||oldKey(key) : key.startsWith(byThread(cmd.thread!)));
    for (const obj of before.values()) {
        if (inScope(obj.key) && !related.has(obj.key)) {
            if (!stale(obj)) return {error:'发现近期写入，暂不能核验，请稍后重试'};
            related.add(obj.key);
        }
    }
    if (snap.data.messages.some(m=>!target(m)&&keys(m).some(k=>related.has(k)))) return {error:'文件存在交叉引用，已停止清理'};
    // Only touch rows from the old implementation. New messages never write to D1.
    const legacy=rows.filter(m=>m.legacy);
    if (!deleting && rows.some(m=>m.archive && m.textKey && before.get(m.textKey)?.size!==m.textSize))
        return {error:'未找到完整的报告正文，已保留原邮件供恢复，请先核对存储'};
    // Fence the sender before deleting the files it depends on. If a claim
    // won the race, leave every object intact and require a fresh snapshot.
    const stop=rows.filter(m=>m.state==='queued' && (deleting || m.archive));
    if (stop.length) {
        for (const m of stop) {
            m.state='cancelled';
            delete m.staged;
            if (m.archive) m.expiresAt=Date.now();
        }
        const saved=await commit(bucket,snap);
        if (!saved) return changed;
        snap.etag=saved.etag;
    }
    if (legacy.length || cmd.action==='deleteAll') {
        const result=cmd.action==='deleteAll' ? await clearAllLegacy(db)
            : deleting ? await clearLegacy(db,cmd.thread!,'delete')
            : await clearLegacyFiles(db,legacy.map(m=>m.seq));
        if (result.remaining) return {...incomplete,remaining:result.remaining};
    }
    await erase(bucket,[...related]);
    const after=await objects(bucket);
    const remaining=[...after.keys()].filter(k=>related.has(k)||inScope(k)).length;
    if (remaining) return {...incomplete,remaining};
    if (deleting) snap.data.messages=snap.data.messages.filter(m=>!target(m));
    else for (const m of rows) forgetFile(m,expired);
    if (!await commit(bucket,snap)) return incomplete;
    const verified=await readIndex(bucket);
    if (!verified) return incomplete;
    const ids=new Set(rows.map(m=>m.seq));
    if (verified.data.messages.some(m=>deleting ? target(m) : ids.has(m.seq) && !!m.archive)) return incomplete;
    if (deleting && (legacy.length || all)) {
        const old=await inspectLegacy(db,all?undefined:cmd.thread);
        const left=old.messages+old.originals+old.assets+old.sent+old.ambiguous;
        if (left) return {...incomplete,remaining:left};
    }
    const checked=await objects(bucket);
    if ([...checked.keys()].some(k=>related.has(k)||inScope(k))) return incomplete;
    const freedBytes=Math.max(0,sum([...before.values()])-sum([...checked.values()]));
    const {files,orphans,missing}=inspect(verified,checked);
    return {verified:true,remaining:0,removedMessages:deleting?rows.length:0,removedFiles,freedBytes,
        remainingFiles:files,orphans,missing};
}

export async function manageDot(db:D1Database,bucket:R2Bucket|undefined,cmd:Command) {
    if (!bucket) return {error:'Dot 存储未绑定'};
    if (!cmd || !['storage','deleteThread','deleteAll','clearFiles','clearAllFiles','cleanOrphans'].includes(cmd.action))
        return {error:'操作无效'};
    if (cmd.action!=='storage' && cmd.confirm!==true) return {error:'请确认清理范围'};
    if (['deleteThread','clearFiles'].includes(cmd.action) && (!cmd.thread || !taskKey.test(cmd.thread))) return {error:'任务编号无效'};
    if (cmd.seq!==undefined && (cmd.action!=='clearFiles' || !Number.isSafeInteger(cmd.seq) || cmd.seq<1)) return {error:'消息编号无效'};
    try {
        const snap=await catalog(db,bucket);
        if (cmd.action==='storage') {
            const found=await objects(bucket);
            if (found.get(indexKey)?.etag!==snap.etag) return changed;
            return {...inspect(snap,found),legacy:await inspectLegacy(db)};
        }
        if (cmd.action==='cleanOrphans') return await sweep(bucket,snap,await objects(bucket));
        return await remove(db,bucket,snap,cmd);
    } catch {
        return cmd.action==='storage'?{error:'无法核对存储，请稍后重试'}:incomplete;
    }
}

// Daily, independent of the ordinary mailbox's cleanup switches. Retrieval also
// checks the exact five-day deadline, even between sweeps.
export async function expireDotFiles(db:D1Database,bucket:R2Bucket) {
    const snap=await readIndex(bucket);
    if (!snap || !snap.data.messages.some(m=>m.expiresAt && m.expiresAt<=Date.now())) return;
    const result=await remove(db,bucket,snap,{action:'clearAllFiles'},true);
    if ('error' in result) throw Error('Incomplete Dot expiry');
}
