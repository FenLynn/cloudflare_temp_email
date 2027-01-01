import { archiveDeadline, change, effectiveMessages, indexKey, readIndex, taskKey, type Catalog } from './dot-catalog.ts';

// A projection of existing messages, never another persisted copy of the conversation.
export function notices(data:Catalog) {
    const groups=new Map<string,{thread:string;first:number;last:number;created:number;count:number;title:string;files:number}>();
    for (const m of effectiveMessages(data.messages)) {
        if (m.state!=='received' || !m.unread) continue;
        const group=groups.get(m.thread) ?? {thread:m.thread,first:m.seq,last:m.seq,created:m.created,count:0,
            title:m.title.slice(0,40),files:0};
        group.count++;
        group.created=m.created;
        group.last=m.seq;
        if (archiveDeadline(m)>Date.now()) group.files+=m.count||0;
        groups.set(m.thread,group);
    }
    return [...groups.values()];
}

export type Receipt={thread:string;seqs:number[]}|{all:true};
export async function dotNotices(bucket:R2Bucket|undefined,read?:Receipt) {
    if (!bucket) throw Error('Dot storage unavailable');
    if (!read && !(await bucket.head(indexKey))?.customMetadata?.unread) return [];
    const snap=await readIndex(bucket);
    if (!snap) return [];
    if (!read) return notices(snap.data);
    if ('thread' in read && (!taskKey.test(read.thread) || !Array.isArray(read.seqs) ||
        !read.seqs.length || read.seqs.length>40 || read.seqs.some(n=>!Number.isSafeInteger(n)||n<=0)))
        throw Error('Invalid Dot receipt');
    // Freeze the scope before a possible CAS retry. Later deliveries stay unread.
    const selected=new Set(snap.data.messages.filter(m=>m.state==='received' && m.unread &&
        ('thread' in read ? m.thread===read.thread && read.seqs.includes(m.seq) : read.all===true)).map(m=>m.seq));
    return change(bucket,snap,data=>{
        let write=false;
        for (const m of data.messages) if (m.unread && selected.has(m.seq) && m.state==='received') {
            delete m.unread;
            write=true;
        }
        return {result:notices(data),write};
    });
}
