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
  const bucket={
    async put(k,v){objects.set(k,new Uint8Array(v));return {}},
    async get(k,{range}={}){const v=objects.get(k);return v && new Response(range ? v.slice(range.offset,range.offset+range.length) : v)},
    async delete(k){objects.delete(k)}
  }
  const send = (input,deliver=m=>sent.push(m)) => sendDot(DB,domains,input,deliver,bucket)
  const read = (input={}) => readDot(DB,domains,input,bucket)
  return {db,DB,seed,sent,send,read,bucket,objects}
}

test('only one exact outbound pair can be pinned; no user-selected SMTP destination', async t=>{
  const f=setup(t)
  f.seed('assistant@dotmail.com.evil.test')
  assert.ok((await f.read()).error)
  assert.equal(await acceptDotReply(f.DB,sender,raw('welcome')),false)
  f.seed()
  assert.equal((await f.read()).channel,channel)
  assert.ok((await f.send({...cmd(),channel:'fake'})).error)
  f.seed('someone@dotmail.com')
  assert.ok((await f.send(cmd())).error)
  assert.equal(f.sent.length,0)
})

test('parallel tasks, out-of-order replies, subject fallback, second device and continued thread',async t=>{
  const f=setup(t);f.seed()
  const a=await f.send(cmd()), b=await f.send(cmd('2'))
  const letter = raw('b','In-Reply-To: '+f.sent[1].headers['Message-ID']+'\r\n')
  assert.equal(await acceptDotReply(f.DB,sender,letter),true)
  assert.equal(await acceptDotReply(f.DB,sender,letter),true)
  assert.equal(await acceptDotReply(f.DB,sender,raw('a','Subject: Re: '+f.sent[0].subject+'\r\n')),true)
  const view=await f.read()
  assert.equal(view.active,a.thread)
  assert.equal(view.messages.length,2)
  assert.equal(view.messages[1].body,'任务完成')
  assert.equal((await f.read({version:view.version})).unchanged,true)
  const other=await f.read({thread:b.thread})
  assert.equal(other.messages.length,2)
  assert.equal((await f.read({original:other.messages[1].seq})).original,letter)
  assert.ok((await f.read({original:other.messages[0].seq})).error)
  f.seed('another@dotmail.com')
  await f.send(cmd('3',b.thread))
  assert.equal(f.sent[2].peer,peer)
  assert.equal(f.sent[2].headers['In-Reply-To'],'<b@example.org>')
  assert.equal(f.sent[2].headers.References,'<b@example.org>')
  assert.equal((await f.read({thread:b.thread,before:other.messages[1].seq})).messages.length,1)
  assert.equal(await acceptDotReply(f.DB,sender,raw('x')),true)
  assert.equal((await f.read()).threads.length,3)
})

test('only successfully archived Dot replies are already read and excluded from inbox and event outbox',async t=>{
  const f=setup(t);f.seed();await f.send(cmd())
  const env = {DB:f.DB, MAIL_EVENTS_ENABLED:true}
  await ensureMailEvents(env)
  const receive=async(address,text)=>{
    if(await acceptDotReply(f.DB,address,text))return
    f.db.prepare('INSERT INTO raw_mails(address,raw) VALUES (?,?)').run(address,text)
  }
  await receive(sender,raw('otp','','auth@example.test'))
  await receive('other@owner.test',raw('other'))
  await receive(sender,raw('reply','References: '+f.sent[0].headers['Message-ID']+'\r\n'))
  const inbox=await getDashboardInbox(env)
  assert.equal(inbox.count,2)
  assert.equal((await listPendingMailEvents(env)).items.length,2)
  assert.equal(inbox.results.some(m=>m.raw.includes('<reply@')),false)
  assert.ok(f.db.prepare("SELECT read_at FROM dashboard_dot_messages WHERE state='received'").get().read_at)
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
  assert.equal(await acceptDotReply(f.DB,sender,bytes,{put:async()=>null}).catch(()=> 'error'),'error')
  assert.equal((await f.read()).messages.length,1)
  for(let i=0;i<2;i++) assert.equal(await acceptDotReply(f.DB,sender,bytes,f.bucket),true)
  const view=await f.read()
  assert.equal(view.active,thread)
  assert.equal(view.messages.length,2)
  const m=view.messages[1]
  assert.equal(m.archiveBytes,bytes.byteLength)
  assert.equal(m.body,'results')
  assert.ok(JSON.stringify(view).length<2048)
  assert.equal(f.objects.size,1)
  const row=f.db.prepare("SELECT original,read_at FROM dashboard_dot_messages WHERE state='received'").get()
  assert.ok(row.read_at && row.original===null)
  assert.equal((await getDashboardInbox(env)).count,0)
  assert.equal((await listPendingMailEvents(env)).items.length,0)
  assert.equal(await new Response(await downloadDot(f.DB,f.bucket,m.seq)).text()===letter,true)
  assert.equal(await downloadDot(f.DB,f.bucket,m.seq,0),null)
  assert.equal(await acceptDotReply(f.DB,sender,letter.replace(peer,'other@dotmail.com'),f.bucket),false)
  assert.equal(f.objects.size,1)
})

test('attachment-only commands keep ordered ranges and never deliver twice',async t=>{
  const f=setup(t);f.seed()
  const files=[{name:'照片.png',data:'AQID'},{name:'note.txt',data:'aGk='}]
  const input={...cmd(),text:'',files}
  await Promise.all([f.send(input),f.send(input)])
  assert.equal(f.sent.length,1)
  assert.equal(f.objects.size,1)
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
  for (const files of [[],Array(5).fill(file),[{...file,name:'../x.txt'}],[{...file,name:'test.html'}],
    [{...file,data:'----'}],[{...file,data:Buffer.alloc(4194305).toString('base64')}],[{...file,uri:'bad'}]])
    assert.ok((await f.send({...cmd(),files})).error)
  const put=f.bucket.put
  f.bucket.put=async()=>{throw Error('offline')}
  assert.ok((await f.send({...cmd(),files:[file]})).error)
  assert.equal((await f.read()).messages.length,0)
  assert.equal(f.sent.length,0)
  f.bucket.put=put
  assert.equal((await f.send({...cmd(),files:[file]})).state,'sent')
  assert.equal(f.sent.length,1)
})
