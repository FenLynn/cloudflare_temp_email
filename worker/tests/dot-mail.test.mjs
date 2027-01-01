import { manageDot, expireDotFiles } from '../src/dot-storage.ts'
import { dotNotices } from '../src/dot-notices.ts'
import { idleLimit } from '../src/dot-catalog.ts'
import { indexKey, retention, resultStatus } from '../src/dot-catalog.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readDot, sendDot, acceptDotReply, downloadDot } from '../src/dot-mail.ts'
import { ensureMailEvents, listPendingMailEvents } from '../src/mail-events.ts'
import { getDashboardInbox } from '../src/dashboard-inbox.ts'

const domains = ['owner.test']
const sender = 'dot@owner.test', peer = 'assistant@dotmail.com'
const channel = sender + '>' + peer
const cmd = (id='1', thread='') => ({id:id.repeat(32),text:'hello '+id,thread,channel})
const raw = (id,headers='',from=peer) => `From: Dot <${from}>\r\nTo: ${sender}\r\nMessage-ID: <${id}@example.org>\r\n${headers}Content-Type: text/plain; charset=utf-8\r\n\r\n任务完成`
function setup(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE sendbox(id INTEGER PRIMARY KEY,address TEXT,raw TEXT);
    CREATE TABLE raw_mails(id INTEGER PRIMARY KEY,address TEXT,source TEXT,message_id TEXT,raw TEXT,metadata TEXT,created_at TEXT);`)
  const DB = {
    prepare(sql) {
      let args = []
      return {
        bind(...v){args=v;return this},
        async run(){ return {success:true,meta:{changes:db.prepare(sql).run(...args).changes}} },
        async first(k){ const row=db.prepare(sql).get(...args);return k ? row?.[k] : row || null },
        async all(){return {results:db.prepare(sql).all(...args)}}
      }
    },
    async batch(list){const out=[];for(const q of list)out.push(await q.run());return out}
  }
  const sent = []
  const seed = (to=peer) => db.prepare('INSERT INTO sendbox(address,raw) VALUES (?,?)').run(sender,JSON.stringify({to_mail:to}))
  const objects=new Map()
  let counter=0
  const bucket={
    async put(k,v,{onlyIf,customMetadata}={}){
      const current=objects.get(k)
      if (onlyIf?.etagMatches && current?.etag!==onlyIf.etagMatches) return null
      if (onlyIf?.etagDoesNotMatch==='*' && current) return null
      if (v instanceof ReadableStream) v=await new Response(v).arrayBuffer()
      const bytes=typeof v==='string'?new TextEncoder().encode(v):new Uint8Array(v)
      const obj={key:k,size:bytes.length,bytes,etag:'e'+(++counter),uploaded:new Date(),customMetadata}
      objects.set(k,obj)
      return obj
    },
    async get(k,{range}={}){
      const obj=objects.get(k)
      if(!obj)return null
      const bytes=obj.bytes
      return Object.assign(new Response(range ? bytes.slice(range.offset,range.offset+range.length) : bytes),obj)
    },
    async head(k){return objects.get(k)||null},
    async list({prefix,cursor}){
      const filtered=[...objects.values()].filter(o=>o.key.startsWith(prefix))
      const i=Number(cursor||0)
      return {objects:filtered.slice(i,i+2),truncated:i+2<filtered.length,cursor:String(i+2)}
    },
    async delete(k){for (const key of [k].flat())objects.delete(key)}
  }
  const send = (input,deliver=m=>sent.push(m)) => sendDot(DB,domains,input,deliver,bucket)
  const read = (input={}) => readDot(DB,domains,input,bucket)
  const force=(input,deliver=m=>sent.push(m))=>controlDotQueue(bucket,domains,deliver,
    {action:'force',id:input.id,thread:input.thread||input.id})
  const tick=(deliver=m=>sent.push(m),check)=>runDueDot(bucket,domains,deliver,check)
  return {db,DB,seed,sent,send,read,bucket,objects,force,tick}
}

test('Dot notices are transient, scoped and receipts never cover a racing delivery',async t=>{
  const f=setup(t);f.seed()
  const {thread}=await f.send(cmd())
  const headers='Subject: Re: '+f.sent[0].subject+'\r\n'
  const reply=id=>acceptDotReply(f.DB,sender,raw(id,headers),f.bucket)
  await reply('one');await reply('one');await reply('two')
  const notices=()=>dotNotices(f.bucket)
  assert.equal((await notices()).length,1)
  assert.equal((await notices())[0].count,2)
  assert.equal(JSON.stringify(await notices()).includes('任务完成'),false)
  assert.equal((await f.read()).threads[0].firstUnread,2)
  assert.equal((await dotNotices(f.bucket,{thread,seqs:[2]}))[0].first,3)
  assert.equal((await dotNotices(f.bucket,{thread:'b'.repeat(32),seqs:[3]}))[0].first,3)
  const original=f.bucket.put
  let racing=true
  f.bucket.put=async (...args)=>{
    if (args[0]===indexKey && racing) {racing=false;await reply('three')}
    return original(...args)
  }
  assert.equal((await dotNotices(f.bucket,{all:true}))[0].first,4)
  assert.equal((await f.read()).messages.at(-1).unread,true)
  await act(f,'deleteThread',{thread})
  assert.deepEqual(await notices(),[])
})

test('180-day thread expiry, no renewal on reads or other sends, stale orphans only',async t=>{
  const f=setup(t);f.seed()
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const start=now
  const {thread}=await f.send({...cmd(),text:'x'.repeat(6000)})
  const old='dot/v2/t/'+thread+'/file/'+'f'.repeat(32)
  const fresh=old.replace('/file/','/text/')
  await f.bucket.put(old,'orphan')
  await f.bucket.put('elsewhere/ordinary','untouched')
  await acceptDotReply(f.DB,sender,raw('one','Subject: Re: '+f.sent[0].subject+'\r\n'),f.bucket)
  now+=idleLimit-1
  await dotNotices(f.bucket,{all:true})
  const b=await f.send(cmd('2'))
  const {version}=await f.read()
  assert.equal((await f.read()).threads.length,2)
  now++
  assert.equal((await f.read({version})).threads.length,1)
  assert.ok((await f.send(cmd('3',thread))).error)
  await f.bucket.put(fresh,'in flight')
  f.objects.get(fresh).uploaded=new Date(now)
  await expireDotFiles(f.DB,f.bucket)
  assert.equal(f.objects.has(old),false)
  assert.equal(f.objects.has(fresh),true)
  assert.equal(f.objects.has('elsewhere/ordinary'),true)
  assert.equal((await f.read()).active,b.thread)
  assert.equal((await view(f)).lastSweep.threads,1)
  assert.equal((await view(f)).lastSweep.remaining,0)
  assert.equal(textOf(f).includes('x'.repeat(6000)),false)
  assert.equal((await view(f)).lastSweep.at,start+idleLimit)
  now+=86400001
  await expireDotFiles(f.DB,f.bucket)
  assert.equal((await view(f)).orphans,0)
})

test('only a new message in this thread extends its long report, never its files',async t=>{
  const f=setup(t);f.seed()
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const {thread}=await f.send({...cmd(),text:'y'.repeat(5000),files:[file]})
  now+=idleLimit-86400000
  await acceptDotReply(f.DB,sender,raw('follow','Subject: Re: '+f.sent[0].subject+'\r\n'),f.bucket)
  now+=86400001
  await expireDotFiles(f.DB,f.bucket)
  assert.equal((await f.read()).messages[0].body.length,5000)
  assert.equal((await view(f)).files,0)
  now+=idleLimit
  await expireDotFiles(f.DB,f.bucket)
  assert.equal(f.objects.size,1)
  assert.deepEqual(await dotNotices(f.bucket),[])
})

test('expired queued uploads cannot be forced and failed physical erasure is retried',async t=>{
  globalThis.FixedLengthStream=class extends TransformStream {constructor(){super()}}
  t.after(()=>{delete globalThis.FixedLengthStream})
  const f=setup(t); f.seed()
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  await f.send(cmd());await f.send(cmd('2'))
  const next=cmd('3'), manifest=Buffer.from(JSON.stringify({...next,items:[{name:'sample.pdf',size:4}]}))
  const stream=new Blob([manifest,'file']).stream()
  const res=await sendDotUpload(f.DB,domains,stream,manifest.length,'https://files.example.test/share?file=',()=>assert.fail(),f.bucket)
  assert.equal(res.state,'queued')
  const {version,clearedFiles}=await f.read({thread:next.id})
  assert.equal(clearedFiles,0)
  const stored=[...f.objects.values()].find(o=>o.key.includes('/file/'))
  assert.equal(stored.customMetadata.expiresAt,String(now+retention))
  now+=retention
  const expired=await f.read({thread:next.id,version})
  assert.equal(expired.clearedFiles,1)
  assert.equal(expired.messages[0].fileState,'expired')
  assert.equal(await downloadDot(f.DB,f.bucket,3,0),null)
  assert.ok((await f.force(next)).error)
  assert.equal(f.sent.length,2)
  const erase=f.bucket.delete
  f.bucket.delete=async()=>{throw Error('interrupted deletion')}
  await assert.rejects(expireDotFiles(f.DB,f.bucket),/interrupted/)
  assert.equal((await view(f)).lastSweep.remaining,1)
  f.bucket.delete=erase
  now+=86400000
  await expireDotFiles(f.DB,f.bucket)
  assert.equal((await view(f)).lastSweep.remaining,0)
  assert.equal(f.objects.size,1)
  assert.equal((await f.read()).messages.at(-1).body,next.text)
  await f.tick()
  assert.equal(f.sent.length,2)
})

test('a racing delivery fences the daily cleanup before any object is erased',async t=>{
  const f=setup(t);f.seed()
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const {thread}=await f.send({...cmd(),text:'x'.repeat(6000)})
  now+=idleLimit
  const real=f.bucket.put
  let raced=false
  f.bucket.put=async (key,...args)=>{
    if (!raced && key===indexKey) {
      raced=true
      const current=await (await f.bucket.get(indexKey)).json()
      current.messages.push({...current.messages[0],seq:current.next++,state:'received',mid:'new',created:now-1,
        nonce:'mail:new',body:'follow-up',textKey:undefined,textSize:undefined})
      await real(indexKey,JSON.stringify(current))
    }
    return real(key,...args)
  }
  await assert.rejects(expireDotFiles(f.DB,f.bucket),/Concurrent/)
  await expireDotFiles(f.DB,f.bucket)
  assert.equal((await f.read({thread})).messages[0].body.length,6000)
  assert.equal((await view(f)).lastSweep.threads,0)
})

test('only one exact outbound pair can be pinned; no user-selected SMTP destination', async t=>{
  const f=setup(t)
  f.seed('assistant@dotmail.com.evil.test')
  assert.ok((await f.read()).error)
  assert.equal(await acceptDotReply(f.DB,sender,raw('welcome'),f.bucket),false)
  f.seed()
  assert.equal((await f.read()).channel,channel)
  assert.ok((await f.send({...cmd(),channel:'fake'})).error)
  f.seed('someone@dotmail.com')
  assert.ok((await f.send(cmd())).error)
  assert.equal(f.sent.length,0)
})

test('global send hint uses two latest submissions, independent of page and task',async t=>{
  const f=setup(t);f.seed()
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  assert.deepEqual((await f.read()).recentSentAt,[])
  const first=now
  const a=await f.send(cmd())
  now+=10000
  const b=await f.send(cmd('2'))
  const second=now
  now+=10000
  await acceptDotReply(f.DB,sender,raw('answer','In-Reply-To: '+f.sent[0].headers['Message-ID']+'\r\n'),f.bucket)
  await f.send(cmd('3'))
  await f.force(cmd('3'),()=>{throw Error('unknown delivery')})
  assert.deepEqual((await f.read({thread:a.thread})).recentSentAt,[second,first])
  assert.deepEqual((await f.read({thread:b.thread})).recentSends,[{at:second,confirmed:false},{at:first,confirmed:true}])
  assert.deepEqual((await f.read({thread:b.thread,before:2})).recentSentAt,[second,first])
  now+=10000
  assert.equal((await f.send(cmd('4',a.thread))).state,'queued')
  assert.equal((await f.force(cmd('4',a.thread))).state,'sent')
  assert.deepEqual((await f.read({thread:''})).recentSentAt,[now,second])
  await manageDot(f.DB,f.bucket,{action:'deleteThread',thread:a.thread,confirm:true})
  assert.deepEqual((await f.read()).recentSentAt,[second])
})

test('feedback confirms only its own original timestamp, even with overlapping sends',async t=>{
  const f=setup(t);f.seed()
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const first=now
  const {thread}=await f.send(cmd())
  now+=60000
  const second=now
  await f.send(cmd('2',thread))
  const reply=(tag,headers)=>acceptDotReply(f.DB,sender,raw(tag,headers),f.bucket)
  now+=600000
  await reply('ambiguous','Subject: Re: '+f.sent[1].subject+'\r\n')
  assert.deepEqual((await f.read()).recentSends.map(m=>m.confirmed),[false,false])
  await reply('old-chain','In-Reply-To: <unknown@example.net>\r\nReferences: '+f.sent[0].headers['Message-ID']+' <unknown@example.net>\r\n')
  assert.deepEqual((await f.read()).recentSends.map(m=>m.confirmed),[false,false])
  await reply('first','In-Reply-To: '+f.sent[0].headers['Message-ID']+'\r\n')
  await reply('extra','In-Reply-To: '+f.sent[0].headers['Message-ID']+'\r\n')
  const partial=await f.read()
  assert.deepEqual(partial.recentSends,[{at:second,confirmed:false},{at:first,confirmed:true}])
  assert.equal(partial.threads[0].state,'received')
  assert.equal(partial.threads[0].pendingCount,1)
  assert.equal(partial.threads[0].pendingSinceLatest,second)
  await reply('second','Subject: Re: '+f.sent[1].subject+'\r\n')
  assert.deepEqual((await f.read()).recentSends,[{at:second,confirmed:true},{at:first,confirmed:true}])
  assert.deepEqual((await f.read()).messages.slice(0,2).map(x=>x.replied),[true,true])
})

test('thread pending counts include off-page sends and track out-of-order replies separately from uncertain sends',async t=>{
  const f=setup(t);f.seed()
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const first=now
  const {thread}=await f.send(cmd())
  now+=60000
  const second=now
  await f.send(cmd('2',thread))
  const other=await f.send(cmd('3'))
  await f.force(cmd('3'))
  const counts=async(id=thread)=>{
    const page=await f.read({thread:other.thread,before:1})
    assert.deepEqual(page.messages,[])
    const task=page.threads.find(x=>x.thread===id)
    return [task.pendingCount,task.pendingSinceLatest,task.unresolvedCount]
  }
  assert.deepEqual(await counts(),[2,second,0])
  const reply=mail=>acceptDotReply(f.DB,sender,raw(mail.text.replaceAll(' ',''),'In-Reply-To: '+mail.headers['Message-ID']+'\r\n'),f.bucket)
  await reply(f.sent[1])
  assert.deepEqual(await counts(),[1,first,0])
  let uncertain, during
  await f.send(cmd('4',thread))
  await f.force(cmd('4',thread),async mail=>{
    uncertain=mail
    during=await counts()
    throw Error('ack lost')
  })
  assert.deepEqual(during,[1,first,1])
  assert.deepEqual(await counts(),[1,first,1])
  await reply(uncertain)
  assert.deepEqual(await counts(),[1,first,0])
  await reply(f.sent[0])
  assert.deepEqual(await counts(),[0,0,0])
  assert.deepEqual(await counts(other.thread),[1,second,0])
})

test('pre-tracking conversations pair a single reply without marking a later submission or rewriting storage',async t=>{
  const f=setup(t);f.seed()
  const {thread}=await f.send(cmd())
  await acceptDotReply(f.DB,sender,raw('first','In-Reply-To: '+f.sent[0].headers['Message-ID']+'\r\n'),f.bucket)
  await f.send(cmd('2',thread))
  const old=await (await f.bucket.get(indexKey)).json()
  for(const m of old.messages) delete m.replied
  await f.bucket.put(indexKey,JSON.stringify(old))
  const version=(await f.bucket.head(indexKey)).etag
  const view=await f.read()
  assert.deepEqual(view.recentSends.map(m=>m.confirmed),[false,true])
  assert.deepEqual(view.messages.filter(x=>x.state==='sent').map(x=>x.replied),[true,false])
  assert.equal(view.threads[0].pendingCount,1)
  assert.equal(view.threads[0].pendingSinceLatest,old.messages[2].created)
  assert.equal((await f.bucket.head(indexKey)).etag,version)
  await acceptDotReply(f.DB,sender,raw('next','Subject: '+f.sent[1].subject+'\r\n'),f.bucket)
  assert.deepEqual((await f.read()).recentSends.map(m=>m.confirmed),[true,true])
  // A legacy thread with two outstanding sends cannot be paired by order.
  const [a,b,c]=old.messages
  old.messages=[a,c,b].map((m,i)=>({...m,seq:i+1,created:a.created+i}))
  await f.bucket.put(indexKey,JSON.stringify(old))
  assert.deepEqual((await f.read()).recentSends.map(m=>m.confirmed),[false,false])
  assert.equal((await f.read()).threads[0].pendingCount,2)
})

test('late feedback resolves an uncertain send without shifting its original window',async t=>{
  const f=setup(t);f.seed()
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const at=now
  let mail
  const outcome=await f.send(cmd(),m=>{mail=m;throw Error('lost acknowledgement')})
  assert.equal(outcome.state,'unknown')
  assert.deepEqual((await f.read()).recentSends,[])
  now+=65*60000
  const answer=raw('late','In-Reply-To: '+mail.headers['Message-ID']+'\r\n')
  for(let i=0;i<2;i++) await acceptDotReply(f.DB,sender,answer,f.bucket)
  const view=await f.read()
  assert.deepEqual(view.recentSends,[{at,confirmed:true}])
  assert.equal(view.messages.length,2)
  assert.equal(view.messages[0].replied,true)
  assert.equal(view.linkOnly,true)
})

test('parallel tasks, out-of-order replies, subject fallback, second device and continued thread',async t=>{
  const f=setup(t);f.seed()
  const a=await f.send(cmd()), b=await f.send(cmd('2'))
  const letter = raw('b','In-Reply-To: '+f.sent[1].headers['Message-ID']+'\r\n')
  assert.equal(await acceptDotReply(f.DB,sender,letter,f.bucket),true)
  assert.equal(await acceptDotReply(f.DB,sender,letter,f.bucket),true)
  assert.equal(await acceptDotReply(f.DB,sender,raw('a','Subject: Re: '+f.sent[0].subject+'\r\n'),f.bucket),true)
  const view=await f.read()
  assert.equal(view.active,a.thread)
  assert.equal(view.messages.length,2)
  assert.equal(view.messages[1].body,'任务完成')
  assert.equal((await f.read({version:view.version})).unchanged,true)
  const other=await f.read({thread:b.thread})
  assert.equal(other.messages.length,2)
  assert.ok((await f.read({original:other.messages[1].seq})).error) // no raw copy for text
  assert.ok((await f.read({original:other.messages[0].seq})).error)
  f.seed('another@dotmail.com')
  await f.send(cmd('3',b.thread))
  await f.force(cmd('3',b.thread))
  assert.equal(f.sent[2].peer,peer)
  assert.equal(f.sent[2].headers['In-Reply-To'],'<b@example.org>')
  assert.equal(f.sent[2].headers.References,'<b@example.org>')
  assert.equal((await f.read({thread:b.thread,before:other.messages[1].seq})).messages.length,1)
  assert.equal(await acceptDotReply(f.DB,sender,raw('x'),f.bucket),true)
  assert.equal((await f.read()).threads.length,3)
})

test('only successfully archived Dot replies are already read and excluded from inbox and event outbox',async t=>{
  const f=setup(t);f.seed();await f.send(cmd())
  const env = {DB:f.DB, MAIL_EVENTS_ENABLED:true}
  await ensureMailEvents(env)
  const receive=async(address,text)=>{
    if(await acceptDotReply(f.DB,address,text,f.bucket))return
    f.db.prepare('INSERT INTO raw_mails(address,raw) VALUES (?,?)').run(address,text)
  }
  await receive(sender,raw('otp','','auth@example.test'))
  await receive('other@owner.test',raw('other'))
  await receive(sender,raw('reply','References: '+f.sent[0].headers['Message-ID']+'\r\n'))
  const inbox=await getDashboardInbox(env)
  assert.equal(inbox.count,2)
  assert.equal((await listPendingMailEvents(env)).items.length,2)
  assert.equal(inbox.results.some(m=>m.raw.includes('<reply@')),false)
  assert.equal((await f.read()).messages.at(-1).state,'received')
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'dashboard_dot_%'").get().n,0)
})

test('concurrent dispatch and uncertain delivery never trigger a second send',async t=>{
  const f=setup(t);f.seed();let n=0
  async function fail(){n++;throw Error('lost response')}
  await Promise.all([f.send(cmd(),fail),f.send(cmd(),fail)])
  assert.equal((await f.send(cmd(),fail)).state,'unknown')
  assert.ok((await f.send({...cmd(),text:'changed'})).error)
  assert.equal(n,1)
  assert.equal((await f.read()).messages.length,1)
})

test('large Dot reply is read immediately, with one private raw object and no ordinary mail event',async t=>{
  const f=setup(t);f.seed();const {thread}=await f.send(cmd())
  const env={DB:f.DB,MAIL_EVENTS_ENABLED:true}
  await ensureMailEvents(env)
  const letter = ['From: Dot <'+peer+'>','Message-ID: <big@example.org>','In-Reply-To: '+f.sent[0].headers['Message-ID'],
    'Content-Type: multipart/mixed; boundary=test','','--test','Content-Type: text/plain','','results','--test',
    'Content-Type: application/pdf','Content-Disposition: attachment; filename=test.pdf','Content-Transfer-Encoding: base64','',
    Buffer.alloc(2000000,19).toString('base64'),'--test--',''].join('\r\n')
  const bytes = new TextEncoder().encode(letter).buffer
  await assert.rejects(acceptDotReply(f.DB,sender,bytes),/unavailable/)
  assert.equal(await acceptDotReply(f.DB,sender,bytes,{...f.bucket,put:async()=>null}).catch(()=> 'error'),'error')
  assert.equal((await f.read()).messages.length,1)
  for(let i=0;i<2;i++) assert.equal(await acceptDotReply(f.DB,sender,bytes,f.bucket),true)
  const view=await f.read()
  assert.equal(view.active,thread)
  assert.equal(view.messages.length,2)
  const m=view.messages[1]
  assert.equal(m.archiveBytes,bytes.byteLength)
  assert.equal(m.body,'results')
  assert.ok(JSON.stringify(view).length<2048)
  assert.equal(f.objects.size,2)
  assert.equal(m.state,'received')
  assert.equal((await getDashboardInbox(env)).count,0)
  assert.equal((await listPendingMailEvents(env)).items.length,0)
  assert.equal(await new Response(await downloadDot(f.DB,f.bucket,m.seq)).text()===letter,true)
  assert.equal(await downloadDot(f.DB,f.bucket,m.seq,0),null)
  assert.equal(await acceptDotReply(f.DB,sender,letter.replace(peer,'other@dotmail.com'),f.bucket),false)
  assert.equal(f.objects.size,2)
})

test('attachment-only commands keep ordered ranges and never deliver twice',async t=>{
  const f=setup(t);f.seed()
  const files=[{name:'照片.png',data:'AQID'},{name:'note.txt',data:'aGk='}]
  const input={...cmd(),text:'',files}
  await Promise.all([f.send(input),f.send(input)])
  assert.equal(f.sent.length,1)
  assert.equal(f.objects.size,2)
  assert.deepEqual(f.sent[0].attachments.map(x=>x.content),files.map(x=>x.data))
  const view=await f.read(),m=view.messages[0]
  assert.equal(view.attachmentsEnabled,true)
  assert.deepEqual(m.files.map(x=>x.size),[3,2])
  assert.equal(JSON.stringify(view).includes('AQID'),false)
  for(const [i,file] of files.entries()) {
    const stream=await downloadDot(f.DB,f.bucket,m.seq,i)
    assert.equal(Buffer.from(await new Response(stream).arrayBuffer()).toString('base64'),file.data)
  }
  for(const i of [undefined,2,-1,4]) assert.equal(await downloadDot(f.DB,f.bucket,m.seq,i),null)
})

test('invalid and unavailable files never reach transport, safe to retry before dispatch',async t=>{
  const f=setup(t);f.seed()
  const file={name:'report.txt',data:'YQ=='}
  for (const files of [[],Array(11).fill(file),[{...file,name:'../x.txt'}],[{...file,name:'test.html'}],
    [{...file,data:'----'}],[{...file,data:Buffer.alloc(4194305).toString('base64')}],[{...file,uri:'bad'}]])
    assert.ok((await f.send({...cmd(),files})).error)
  await f.read()
  const put=f.bucket.put
  f.bucket.put=async()=>{throw Error('offline')}
  assert.ok((await f.send({...cmd(),files:[file]})).error)
  assert.equal((await f.read()).messages.length,0)
  assert.equal(f.sent.length,0)
  f.bucket.put=put
  assert.equal((await f.send({...cmd(),files:[file]})).state,'sent')
  assert.equal(f.sent.length,1)
})

const file={name:'file.tsv',data:'YQ=='}
const act=(f,action,opts={})=>manageDot(f.DB,f.bucket,{action,confirm:true,...opts})
const view=f=>act(f,'storage')
const textOf=f=>new TextDecoder().decode(f.objects.get(indexKey).bytes)

test('incoming report list needs no archive reads, and cleanup also forgets names',async t=>{
  const f=setup(t);f.seed()
  const {thread}=await f.send(cmd())
  const parts=['# First report','# Second report']
  const eml=['From: '+peer,'In-Reply-To: '+f.sent[0].headers['Message-ID'],'Message-ID: <pair@example.org>',
    'Content-Type: multipart/mixed; boundary=part','','--part','Content-Type: text/plain','','summary',
    ...parts.flatMap(text=>['--part','Content-Type: text/markdown','Content-Disposition: attachment; filename=report.md',
      'Content-Transfer-Encoding: base64','',Buffer.from(text).toString('base64')]),'--part--',''].join('\r\n')
  await acceptDotReply(f.DB,sender,eml,f.bucket)
  const get=t.mock.method(f.bucket,'get')
  for(let i=0;i<2;i++){
    const msg=(await f.read()).messages.at(-1)
    assert.equal(msg.fileCount,2)
    assert.deepEqual(msg.files,parts.map(text=>({name:'report.md',type:'text/markdown',size:Buffer.byteLength(text)})))
  }
  assert.equal(get.mock.calls.some(call=>call.arguments[0].includes('/file/')),false)
  assert.equal(await downloadDot(f.DB,f.bucket,2,0),null)
  const result=await act(f,'clearFiles',{thread,seq:2})
  assert.equal(result.verified,true)
  assert.equal(result.remainingFiles,0)
  assert.equal(result.orphans,0)
  const read=await f.read()
  assert.ok(read.messages.at(-1).body.includes('summary'))
  assert.ok(!JSON.stringify(read).includes('report.md'))
  assert.ok(!(await (await f.bucket.get('dot/v2/catalog.json')).text()).includes('report.md'))
})

test('complete report survives 120h expiry; no attachment reads after deadline, no new D1 writes',async t=>{
  const f=setup(t);f.seed()
  let time=Date.now()
  t.mock.method(Date,'now',()=>time)
  const {thread}=await f.send({...cmd(),files:[file]})
  const body=['<<<DOT_RESULT_V1>>>','{"status":"completed","title":"result","format":"markdown"}','<<<MARKDOWN>>>',
    '# Report','a'.repeat(150000),'last paragraph','<<<END_DOT_RESULT>>>'].join('\r\n')
  const eml=['From: '+peer,'In-Reply-To: '+f.sent[0].headers['Message-ID'],'Message-ID: <report@example.org>',
    'Content-Type: multipart/mixed; boundary=part','','--part','Content-Type: text/plain; charset=utf-8','',body,
    '--part','Content-Type: text/plain','Content-Disposition: attachment; filename=raw.txt','Content-Transfer-Encoding: base64','','ZGF0YQ==','--part--',''].join('\r\n')
  await acceptDotReply(f.DB,sender,eml,f.bucket)
  const state=await f.read()
  assert.deepEqual(state.messages.at(-1).files,[{name:'raw.txt',type:'text/plain',size:4}])
  assert.equal(state.messages.at(-1).fileCount,1)
  assert.equal(state.threads[0].resultStatus,'completed')
  assert.ok(state.messages.at(-1).body.includes('last paragraph'))
  assert.equal((await view(f)).files,2)
  assert.equal(state.messages[0].expiresAt,time+retention)
  time+=5*86400000-1
  assert.ok(await downloadDot(f.DB,f.bucket,2))
  time++
  assert.equal(await downloadDot(f.DB,f.bucket,2),null)
  assert.equal(await downloadDot(f.DB,f.bucket,1,0),null)
  await expireDotFiles(f.DB,f.bucket)
  assert.equal((await view(f)).files,0)
  assert.equal((await f.read()).messages[1].files,undefined)
  assert.equal((await f.read()).messages[1].fileCount,undefined)
  assert.equal((await f.read()).messages[1].fileState,'expired')
  assert.equal((await f.read()).messages[1].body,state.messages[1].body)
  assert.equal((await act(f,'deleteThread',{thread})).verified,true)
  assert.equal(f.objects.size,1)
  assert.ok(!textOf(f).includes(thread))
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM sendbox').get().n,1)
})

test('deleting a conversation purges files, message IDs, text and indexes only within its scope',async t=>{
  const f=setup(t);f.seed()
  const {at}=clock(t)
  const {thread}=await f.send({...cmd(),text:'marker-a',files:[file]})
  const b=await f.send({...cmd('2'),text:'must stay',files:[file]})
  at(62) // This fixture covers three already-sent legacy inline archives.
  await f.send({...cmd('3',thread),text:'long'.repeat(2000),files:[file]})
  const before=await view(f)
  assert.equal(before.messages,3)
  assert.equal(before.files,3)
  assert.equal(before.orphans,0)
  assert.equal(before.bytes,[...f.objects.values()].reduce((n,o)=>n+o.size,0))
  assert.ok((await manageDot(f.DB,f.bucket,{action:'deleteThread',thread})).error)
  const cleared=await act(f,'clearFiles',{thread,seq:1})
  assert.equal(cleared.removedFiles,1)
  const after=await view(f)
  assert.equal(cleared.remainingFiles,after.files)
  assert.equal(cleared.orphans,after.orphans)
  assert.equal(cleared.missing,after.missing)
  assert.equal((await f.read({thread})).messages[0].fileState,'cleared')
  assert.equal((await view(f)).files,2)
  assert.ok((await act(f,'deleteAll',{version:before.version})).error)
  const removed=await act(f,'deleteThread',{thread})
  assert.equal(removed.verified,true)
  assert.equal(removed.removedMessages,2)
  assert.equal(removed.remaining,0)
  assert.ok(removed.freedBytes>8000)
  for(const item of [thread,'marker-a',cmd('3').id]) assert.equal(textOf(f).includes(item),false)
  assert.equal([...f.objects.keys()].some(k=>k.includes(thread)),false)
  assert.equal((await f.read()).active,b.thread)
  assert.ok(await downloadDot(f.DB,f.bucket,2,0))
  assert.equal((await act(f,'clearAllFiles',{version:(await view(f)).version})).verified,true)
  assert.equal((await f.read()).messages[0].body,'must stay')
  assert.equal((await act(f,'deleteAll',{version:(await view(f)).version})).verified,true)
  assert.equal((await view(f)).messages,0)
  assert.equal(f.objects.size,1)
  assert.equal((await f.read()).channel,channel)
})

test('a failed delete stays visible, and cannot report success; orphan cleanup is isolated and paginated',async t=>{
  const f=setup(t);f.seed()
  const {thread}=await f.send({...cmd(),files:[file]})
  const realDelete=f.bucket.delete
  f.bucket.delete=async()=>{}
  const result=await act(f,'deleteThread',{thread})
  assert.ok(result.error && result.remaining===1 && !result.verified)
  assert.equal((await view(f)).messages,1)
  f.bucket.delete=realDelete
  const extra='dot/v2/t/'+thread+'/file/'+'b'.repeat(32)
  await f.bucket.put(extra,'extra')
  await f.bucket.put('unrelated/data','private')
  assert.equal((await view(f)).orphans,1)
  assert.equal((await act(f,'cleanOrphans')).remaining,1)
  f.objects.get(extra).uploaded=new Date(0)
  assert.equal((await act(f,'cleanOrphans')).verified,true)
  assert.equal((await view(f)).orphanBytes,0)
  assert.ok((await act(f,'deleteThread',{thread})).verified)
  assert.ok(f.objects.has('unrelated/data'))
})

test('result status requires a complete non-quoted result',()=>{
  const valid='<<<DOT_RESULT_V1>>>\n{"status":"needs_input","title":"x","format":"markdown"}\n<<<MARKDOWN>>>\n$P$\n<<<END_DOT_RESULT>>>'
  assert.equal(resultStatus(valid),'needs_input')
  assert.equal(resultStatus(valid.slice(0,-1)),undefined)
  assert.equal(resultStatus('earlier\n'+valid),undefined)
  assert.equal(resultStatus(valid.replace('needs_input','bogus')),undefined)
})

test('legacy MIME migration keeps full text, expires old files and verifies the old archive on deletion',async t=>{
  const f=setup(t)
  f.db.exec("CREATE TABLE dashboard_dot_link(id INTEGER PRIMARY KEY,sender TEXT,peer TEXT);"+
    "CREATE TABLE dashboard_dot_messages(seq INTEGER PRIMARY KEY,nonce TEXT UNIQUE,thread TEXT,title TEXT,state TEXT,body TEXT,mid TEXT,created INTEGER,original TEXT);"+
    "CREATE TABLE dashboard_dot_assets(nonce TEXT PRIMARY KEY,object_key TEXT,bytes INTEGER,files TEXT);")
  f.db.prepare('INSERT INTO dashboard_dot_link VALUES(1,?,?)').run(sender,peer)
  const thread='c'.repeat(32),key='dot/v1/'+crypto.randomUUID()
  const eml=['From: '+peer,'Content-Type: multipart/mixed; boundary=p','','--p','Content-Type: text/plain','','a'.repeat(120000),
    'end of report','--p','Content-Type: text/plain','Content-Disposition: attachment; filename=a.txt','','content','--p--',''].join('\r\n')
  const received=Date.now()-3600000
  f.db.prepare("INSERT INTO dashboard_dot_messages VALUES(7,'mail:test',?,'title','received','old truncated text','<old@example.test>',?,NULL)").run(thread,received)
  f.db.prepare("INSERT INTO dashboard_dot_assets VALUES('mail:test',?,?,NULL)").run(key,eml.length)
  await f.bucket.put(key,eml)
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const first=await f.read()
  assert.ok(first.messages[0].body.endsWith('end of report'))
  assert.equal(first.messages[0].expiresAt,received+5*86400000)
  assert.equal((await view(f)).legacy.assets,1)
  now+=retention
  await expireDotFiles(f.DB,f.bucket)
  assert.equal(f.objects.has(key),false)
  const state=await view(f)
  assert.equal(state.legacy.assets,0)
  assert.equal(state.legacy.messages,1)
  assert.equal((await f.read()).messages[0].body,first.messages[0].body)
  assert.ok((await act(f,'deleteAll',{version:state.version})).verified)
  assert.equal((await view(f)).legacy.messages,0)
  assert.equal(f.objects.size,1)
})

test('unavailable legacy storage never prevents R2 cleanup, exact v1 rows are retried',async t=>{
  const f=setup(t)
  f.db.exec("CREATE TABLE dashboard_dot_link(id INTEGER PRIMARY KEY,sender TEXT,peer TEXT);"+
    "CREATE TABLE dashboard_dot_messages(seq INTEGER PRIMARY KEY,nonce TEXT UNIQUE,thread TEXT,title TEXT,state TEXT,body TEXT,mid TEXT,created INTEGER,original TEXT);")
  f.db.prepare('INSERT INTO dashboard_dot_link VALUES(1,?,?)').run(sender,peer)
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  f.db.prepare("INSERT INTO dashboard_dot_messages VALUES(8,'mail:old',?,'old','received',?,'<old@example.test>',?,NULL)")
    .run('c'.repeat(32),'y'.repeat(5300),now-10)
  await f.read()
  await f.send({...cmd('a'),text:'z'.repeat(6000)})
  now+=idleLimit
  await assert.rejects(expireDotFiles({prepare(){throw Error('unavailable')}},f.bucket),/Residual/)
  assert.equal(f.objects.size,1)
  assert.equal((await f.read()).threads.length,0)
  assert.equal((await view(f)).lastSweep.retryLegacy,true)
  assert.equal((await view(f)).legacy.messages,1)
  now+=86400000
  await expireDotFiles(f.DB,f.bucket)
  assert.equal((await view(f)).legacy.messages,0)
  assert.equal((await view(f)).lastSweep.remaining,0)
})

test('partial deletion remains retryable without losing another thread',async t=>{
  const f=setup(t); f.seed()
  const {thread}=await f.send({...cmd(),text:'x'.repeat(6000),files:[file]})
  await f.send(cmd('2'))
  const real=f.bucket.delete
  f.bucket.delete=async list=>{await real([list[0]]); throw Error('connection lost')}
  assert.ok((await act(f,'deleteThread',{thread})).error)
  assert.equal((await view(f)).missing,1)
  f.bucket.delete=real
  assert.ok((await act(f,'deleteThread',{thread})).verified)
  assert.equal((await view(f)).missing,0)
  assert.equal((await f.read()).messages[0].body,'hello 2')
})

test('concurrent changes invalidate stale claims without resurrecting a deleted thread',async t=>{
  const f=setup(t);f.seed()
  await Promise.all([f.send(cmd('1')),f.send(cmd('2'))])
  assert.equal(f.sent.length,2)
  const v=await view(f)
  assert.equal(v.messages,2)
  const before=await f.read({thread:cmd('1').id})
  await act(f,'deleteThread',{thread:cmd('1').id})
  const next=await f.read({thread:cmd('1').id,version:before.version})
  assert.equal(next.active,'')
  assert.equal(next.messages.length,0)
  assert.equal(next.threads.length,1)
  assert.ok((await act(f,'deleteAll',{version:v.version})).error)
})

import {sendDotUpload,controlDotQueue,runDueDot} from '../src/dot-mail.ts'
import {readSharedFile} from '../src/dot-transfer.ts'
import {createHash} from 'node:crypto'

const min=60000
function clock(t) {
  const start=Date.UTC(2026,10,12,10)
  let now=start
  t.mock.method(Date,'now',()=>now)
  return {start,at:n=>{now=start+n*min}}
}

test('idle cron is one head only; global FIFO survives a closed client and respects actual send times',async t=>{
  const f=setup(t);f.seed()
  const {start,at}=clock(t)
  const a=await f.send(cmd())
  at(20);await f.send(cmd('2'))
  at(25);const c=await f.send(cmd('3',a.thread))
  at(30);const d=await f.send(cmd('4'))
  assert.equal(c.state,'queued')
  assert.equal(c.due,start+61*min)
  assert.equal(d.due,start+81*min)
  assert.equal((await f.read()).queueCount,2)
  assert.equal((await f.send(cmd('4'))).state,'queued')
  assert.equal(f.sent.length,2)
  const head=t.mock.method(f.bucket,'head')
  const get=t.mock.method(f.bucket,'get')
  const put=t.mock.method(f.bucket,'put')
  at(60);await f.tick()
  assert.equal(head.mock.callCount(),1)
  assert.equal(get.mock.callCount()+put.mock.callCount(),0)
  at(61);await Promise.all([f.tick(),f.tick()])
  assert.equal(f.sent.length,3)
  assert.equal(f.sent[2].text,'hello 3')
  assert.equal(f.sent[2].headers['In-Reply-To'],f.sent[0].headers['Message-ID'])
  at(80);await f.tick();assert.equal(f.sent.length,3)
  at(81);await f.tick();assert.equal(f.sent.length,4)
  assert.equal((await f.read()).queueCount,0)
  assert.equal((await f.read()).recentSentAt[0],Date.now())
})

test('force bypasses one item, leaves FIFO in place, no resend on concurrent tick or lost acknowledgement',async t=>{
  const f=setup(t);f.seed()
  const {at}=clock(t)
  await Promise.all(['1','2','3','4'].map(id=>f.send(cmd(id))))
  assert.equal(f.sent.length,2)
  const rows=(await f.read()).threads.filter(x=>x.state==='queued')
  const newer=cmd(rows[0].thread[0]),older=cmd(rows[1].thread[0])
  at(30)
  await Promise.all([f.force(newer),f.force(newer)])
  assert.equal(f.sent.length,3)
  assert.equal(f.sent.at(-1).text,newer.text)
  assert.equal((await f.read()).queueCount,1)
  at(61)
  let n=0
  const uncertain=async()=>{n++;throw Error('timeout')}
  await Promise.all([f.force(older,uncertain),f.tick(uncertain)])
  at(160);await f.tick(uncertain)
  assert.equal(n,1)
  assert.ok((await f.force(older)).error)
  assert.equal((await f.read({thread:older.id})).messages[0].state,'unknown')
})

test('only explicit provider failure releases capacity; a reply never acknowledges a queued message',async t=>{
  const f=setup(t);f.seed()
  const {at}=clock(t)
  const a=await f.send(cmd(),async mail=>{f.sent.push(mail);return 'id1'})
  await f.send(cmd('2'))
  await f.send(cmd('3',a.thread))
  at(2);await f.tick(undefined,async()=> 'sent')
  assert.equal(f.sent.length,2)
  at(15);await f.tick(undefined,async()=> 'bounced')
  assert.equal(f.sent.length,3)
  assert.equal((await f.read({thread:a.thread})).messages[0].state,'bounced')
  const queued=await f.send(cmd('4',a.thread))
  assert.equal(queued.state,'queued')
  await acceptDotReply(f.DB,sender,raw('reply','Subject: '+f.sent[2].subject+'\r\n'),f.bucket)
  const page=await f.read()
  assert.equal(page.messages[1].replied,true)
  assert.equal(page.messages[2].replied,false)
  assert.equal(page.threads[0].queuedCount,1)
})

test('staged attachments stay private until dispatch, original five-day limit, cleanup prevents dispatch',async t=>{
  globalThis.FixedLengthStream=class extends TransformStream {constructor(){super()}}
  t.after(()=>{delete globalThis.FixedLengthStream})
  const f=setup(t);f.seed()
  const {at}=clock(t)
  await f.send(cmd());await f.send(cmd('2'))
  const base='https://files.example.test/share?file='
  async function stage(id){
    const manifest=Buffer.from(JSON.stringify({...cmd(id),text:'a'.repeat(5000),items:[{name:'a.md',size:4}]}))
    const data=new Blob([manifest,'file']).stream()
    const res=await sendDotUpload(f.DB,domains,data,manifest.length,base,m=>f.sent.push(m),f.bucket)
    assert.equal(res.state,'queued')
    return res.thread
  }
  const a=await stage('a'), b=await stage('b'), c=await stage('c'), d=await stage('d')
  const stored=(await (await f.bucket.get(indexKey)).json()).messages[2]
  assert.equal(stored.links,undefined)
  assert.equal(stored.expiresAt,stored.queuedAt+retention)
  assert.equal(stored.expiresAt,Number(f.objects.get(stored.archive).customMetadata.expiresAt))
  assert.equal((await view(f)).orphans,0)
  const before=f.objects.size
  const cancel=()=>controlDotQueue(f.bucket,domains,()=>assert.fail(),{action:'cancel',id:b,thread:b})
  assert.equal((await cancel()).state,'cancelled')
  assert.equal(f.objects.size,before-2)
  assert.ok((await cancel()).error)
  assert.ok((await act(f,'deleteThread',{thread:c})).verified)
  assert.ok((await act(f,'clearFiles',{thread:d})).verified)
  at(78);await f.tick()
  const link=f.sent.at(-1).text.split(base)[1]
  assert.equal((await (await readSharedFile(f.bucket,link,false)).text()),'file')
  assert.equal((await f.read({thread:a})).messages[0].expiresAt,stored.created+retention)
  at(200);await f.tick()
  assert.equal(f.sent.length,3)
  assert.equal((await f.read()).queueCount,0)
  assert.equal((await view(f)).orphans,0)
})

test('unreadable feedback, missing payload and a concurrent cancellation cannot cause a second or incomplete send',async t=>{
  const f=setup(t);f.seed()
  const {at}=clock(t)
  await f.send(cmd(),async mail=>{f.sent.push(mail);return 'unreadable'})
  await f.send(cmd('2'))
  await f.send({...cmd('3'),text:'long'.repeat(2000)})
  await f.send({...cmd('4'),text:'text'.repeat(2000)})
  at(3)
  let checks=0
  await f.tick(undefined,async()=>{checks++;throw Error('no read permission')})
  at(30);await f.tick(undefined,async()=>{checks++})
  assert.equal(checks,1)
  assert.equal(f.sent.length,2)
  const stored=(await (await f.bucket.get(indexKey)).json()).messages
  await f.bucket.delete(stored[2].textKey)
  at(62);await f.tick()
  assert.equal((await f.read({thread:cmd('3').id})).messages[0].state,'incomplete')
  const realGet=f.bucket.get
  let cancelled=false
  f.bucket.get=async(k,...args)=>{
    const obj=await realGet(k,...args)
    if(k===stored[3].textKey && !cancelled){
      cancelled=true
      const id=cmd('4').id
      await controlDotQueue(f.bucket,domains,()=>assert.fail(),{action:'cancel',id,thread:id})
    }
    return obj
  }
  await f.tick()
  assert.equal(cancelled,true)
  assert.equal(f.sent.length,2)
  assert.equal((await f.read()).queueCount,0)
})

test('Dot raw transfer delivers exact bytes, isolates range links, and revokes them with the archive', async t=>{
  globalThis.FixedLengthStream=class extends TransformStream {constructor(){super()}}
  t.after(()=>{delete globalThis.FixedLengthStream})
  const f=setup(t)
  f.seed()
  await f.send(cmd('d'))
  const base='https://files.example.test/share?file='
  const send=async(id,entries,override={},pilot)=>{
    const items=entries.map(([name,bytes])=>({name,size:bytes.length}))
    const manifest=Buffer.from(JSON.stringify({...cmd(id),items,...override}))
    const body=new Blob([manifest,...entries.map(e=>e[1])]).stream()
    return sendDotUpload(f.DB,domains,body,manifest.length,base,m=>f.sent.push(m),f.bucket,pilot)
  }
  const a=Buffer.alloc(5000000,17), b=Buffer.alloc(11000000,18)
  const inputs=[['sample.pdf',a],['大文件.pdf',b],['last.md',Buffer.from('note')]]
  const bad=await send('b',inputs,{items:[{name:'bad.pdf',size:888}]})
  assert.ok(bad.error)
  assert.ok((await send('b',inputs,{items:[{name:'bad.pdf',size:99999999}]})).error)
  assert.ok((await send('b',inputs,{peer:'other@example.test'})).error)
  assert.ok((await send('b',inputs,{},['not-the-digest'])).error)
  assert.equal(f.sent.length,1)
  assert.equal(f.objects.size,1)
  const result=await send('a',inputs)
  assert.equal(result.state,'sent',JSON.stringify(result))
  const msg=f.sent.at(-1)
  assert.equal(msg.attachments,undefined)
  const grants=msg.text.split(base).slice(1).map(line=>line.slice(0,64))
  assert.equal(new Set(grants).size,3)
  assert.deepEqual((await f.read()).messages[0].files.map(x=>x.linked),[true,true,true])
  for (const [i,ticket] of grants.entries()) {
    assert.match(ticket,/^[a-f0-9]{64}$/)
    assert.ok(!JSON.stringify(await f.read()).includes(ticket))
    const response=await readSharedFile(f.bucket,ticket,false)
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(inputs[i][1]))
  }
  assert.ok(msg.text.includes(createHash('sha256').update(b).digest('hex')))
  const grant=grants[1]
  assert.ok(!JSON.stringify(await f.read()).includes(grant))
  assert.ok(!Buffer.from(f.objects.get(indexKey).bytes).toString().includes(grant))
  assert.equal(await readSharedFile(f.bucket,'0'.repeat(64),false),null)
  const lookup=()=>readSharedFile(f.bucket,grant,false)
  assert.equal((await readSharedFile(f.bucket,grant,true)).body,null)
  assert.ok(Buffer.from(await (await lookup()).arrayBuffer()).equals(b))
  await send('a',inputs)
  assert.equal(f.sent.length,2)
  const realNow=Date.now
  try {Date.now=()=>realNow()+retention+1; assert.equal(await lookup(),null)} finally {Date.now=realNow}
  const del=await manageDot(f.DB,f.bucket,{action:'deleteThread',thread:result.thread,confirm:true})
  assert.equal(del.remaining,0)
  assert.equal(await lookup(),null)
  assert.equal(f.objects.size,1)
  assert.equal((await f.read()).threads.length,1)
})
