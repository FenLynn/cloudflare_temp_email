import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { legacyLink, migrateLegacy, clearLegacy, inspectLegacy } from '../src/dot-legacy.ts'

const pair={sender:'dot@owner.test',peer:'assistant@dotmail.com'}
const a='a'.repeat(32), b='b'.repeat(32)
const epoch=Date.UTC(2026,10,1)
const empty={messages:0,originals:0,assets:0,sent:0,ambiguous:0}

function fixture(t) {
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const bindings=[]
  const DB={
    prepare(sql) {
      let args=[]
      return {
        bind(...values){if(sql.startsWith('DELETE FROM sendbox'))bindings.push(Buffer.byteLength(values[0]));args=values;return this},
        async first(key){const row=db.prepare(sql).get(...args);return key?row?.[key]:row && {...row} || null},
        async all(){return {results:db.prepare(sql).all(...args)}},
        async run(){return db.prepare(sql).run(...args)}
      }
    },
    async batch(list) {
      db.exec('BEGIN')
      try {for (const q of list) await q.run();db.exec('COMMIT')}
      catch(e){db.exec('ROLLBACK');throw e}
    }
  }
  function setup(files=true) {
    db.exec("CREATE TABLE dashboard_dot_link(id INTEGER PRIMARY KEY,sender TEXT,peer TEXT);"+
      "CREATE TABLE dashboard_dot_messages(seq INTEGER PRIMARY KEY,nonce TEXT UNIQUE,thread TEXT,title TEXT,state TEXT,body TEXT,mid TEXT,created INTEGER,read_at INTEGER,original TEXT);"+
      "CREATE TABLE raw_mails(id INTEGER PRIMARY KEY,raw TEXT);INSERT INTO raw_mails VALUES(1,'inbox');"+
      "CREATE TABLE sendbox(id INTEGER PRIMARY KEY,address TEXT,raw TEXT,created_at DATETIME DEFAULT CURRENT_TIMESTAMP)")
    if(files)db.exec("CREATE TABLE dashboard_dot_assets(nonce TEXT PRIMARY KEY,object_key TEXT,bytes INTEGER,files TEXT)")
    db.prepare('INSERT INTO dashboard_dot_link VALUES(1,?,?)').run(pair.sender,pair.peer)
  }
  function message(seq,thread=a,nonce=thread,body='hello') {
    const incoming=nonce.startsWith('mail:')
    db.prepare('INSERT INTO dashboard_dot_messages VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(seq,nonce,thread,'title',incoming?'received':'sent',body,incoming?nonce.slice(5):'<dot-'+nonce+'@owner.test>',
        epoch,incoming?epoch:null,incoming?'original '+seq:null)
  }
  function sent(thread=a,overrides={},address=pair.sender) {
    const raw={version:'v2',subject:'[Dot-'+thread.slice(0,16)+'] title',to_mail:pair.peer,from_name:'',to_name:'',
      content:'hello',is_html:false,geoData:{ip:'unknown'},...overrides}
    return db.prepare("INSERT INTO sendbox(address,raw,created_at) VALUES(?,?,datetime(?,'unixepoch'))")
      .run(address,JSON.stringify(raw),epoch/1000).lastInsertRowid
  }
  return {db,DB,setup,message,sent,bindings}
}

test('missing legacy schema is a no-op, not an implicit schema creation',async t=>{
  const {db,DB}=fixture(t)
  assert.equal(await legacyLink(DB),null)
  await migrateLegacy(DB,()=>assert.fail())
  assert.deepEqual(await inspectLegacy(DB),empty)
  assert.deepEqual(await clearLegacy(DB,a,'delete'),{remaining:0})
  assert.equal(db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n,0)
  await assert.rejects(inspectLegacy({prepare(){throw Error('unreachable')}}),/unreachable/)
})

test('legacy text-only migration pages, stops on failure and can be replayed without touching source data',async t=>{
  const {db,DB,setup,message}=fixture(t)
  setup(false)
  for(let i=1;i<=19;i++)message(i*2,a,'mail:<m'+i+'@example.test>')
  const before=db.prepare('SELECT total_changes() AS n').get().n
  const results=new Map()
  await assert.rejects(migrateLegacy(DB,async row=>{
    if(row.seq===18)throw Error('archive down')
    results.set(row.nonce,row)
  }),/archive down/)
  assert.equal(results.size,8)
  await migrateLegacy(DB,async row=>results.set(row.nonce,row))
  assert.equal(results.size,19)
  assert.equal([...results.values()].at(-1).original,'original 38')
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n,before)
  assert.equal((await inspectLegacy(DB,a)).originals,19)
})

test('old MIME and packed files migrate, then file expiry retains text, nonce, other thread and exact sendbox match',async t=>{
  const {db,DB,setup,message,sent}=fixture(t)
  setup()
  message(1);message(2,a,'mail:<1@dotmail.com>');message(3,b,'mail:<2@dotmail.com>');sent()
  const files=[{name:'a.pdf',type:'application/pdf',size:100}]
  db.prepare("INSERT INTO dashboard_dot_assets VALUES(?,'dot/v1/record',100,?)").run(a,JSON.stringify(files))
  const rows=[]
  await migrateLegacy(DB,async row=>rows.push(row))
  assert.deepEqual(rows[0].files,files)
  assert.equal(rows[0].objectKey,'dot/v1/record')
  assert.equal(rows[1].original,'original 2')
  assert.deepEqual(await clearLegacy(DB,a,'files',2),{remaining:0})
  assert.deepEqual(await inspectLegacy(DB,a),{...empty,messages:2,assets:1,sent:1})
  for(let n=0;n<2;n++)assert.deepEqual(await clearLegacy(DB,a,'files'),{remaining:0})
  assert.deepEqual(await inspectLegacy(DB,a),{...empty,messages:2,sent:1})
  for(let n=0;n<2;n++)assert.deepEqual(await clearLegacy(DB,a,'delete'),{remaining:0})
  assert.deepEqual(await inspectLegacy(DB,a),empty)
  assert.deepEqual(await inspectLegacy(DB,b),{...empty,messages:1,originals:1})
  assert.deepEqual(await legacyLink(DB),pair)
  assert.equal(db.prepare('SELECT raw FROM raw_mails').get().raw,'inbox')
})

test('only exact internal sendbox copies are removed, ambiguous matches are reported on retries',async t=>{
  const {db,DB,setup,message,sent}=fixture(t)
  setup()
  message(1);message(2,b);message(3,a,'c'.repeat(32),'')
  sent();sent(a,{subject:'Re: [Dot-'+a.slice(0,16)+'] title',content:'请查看附件。'})
  sent(b)
  sent(a,{subject:'regular mail'})
  sent(a,{to_mail:'other@dotmail.com'})
  sent(a,{},'someone@owner.test')
  sent(a,{geoData:{ip:'192.0.2.1'}})
  sent(a,{content:'unrelated'})
  assert.deepEqual(await inspectLegacy(DB,a),{...empty,messages:2,sent:2,ambiguous:2})
  for(let i=0;i<2;i++)assert.ok((await clearLegacy(DB,a,'delete')).remaining>0)
  assert.deepEqual(await inspectLegacy(DB,a),{...empty,messages:2,sent:2,ambiguous:2})
  assert.deepEqual(db.prepare('SELECT id FROM sendbox ORDER BY id').all().map(r=>r.id),[1,2,3,4,5,6,7,8])
  db.exec("DELETE FROM sendbox WHERE id IN (7,8)")
  assert.deepEqual(await clearLegacy(DB,a,'delete'),{remaining:0})
  assert.deepEqual(db.prepare('SELECT id FROM sendbox ORDER BY id').all().map(r=>r.id),[3,4,5,6])
  assert.deepEqual(await inspectLegacy(DB,b),{...empty,messages:1,sent:1})
})

test('large sendbox removals use bounded UTF-8 batches',async t=>{
  const {DB,setup,message,sent,bindings}=fixture(t)
  setup()
  for(let i=1;i<=19;i++){
    const content='值'.repeat(11800)+i
    message(i,a,i===1?a:i.toString(16).padStart(32,'0'),content)
    sent(a,{content,subject:(i===1?'':'Re: ')+'[Dot-'+a.slice(0,16)+'] title'})
  }
  assert.deepEqual(await clearLegacy(DB,a,'delete'),{remaining:0})
  assert.ok(bindings.length>=2 && bindings.every(n=>n<=500000))
})

test('duplicate candidates, invalid scope and interrupted cleanup never erase unrelated mail',async t=>{
  const {db,DB,setup,message,sent}=fixture(t)
  setup()
  message(1);sent();sent()
  assert.equal((await inspectLegacy(DB,a)).ambiguous,2)
  await assert.rejects(clearLegacy(DB,'','delete'))
  await assert.rejects(clearLegacy(DB,a,'delete',1))
  await assert.rejects(clearLegacy(DB,a,'files',-1))
  db.exec("DELETE FROM sendbox WHERE id=2;CREATE TRIGGER stop_delete BEFORE DELETE ON dashboard_dot_messages BEGIN SELECT RAISE(ABORT,'stopped');END")
  await assert.rejects(clearLegacy(DB,a,'delete'),/stopped/)
  assert.equal((await inspectLegacy(DB,a)).sent,1)
  db.exec("DROP TRIGGER stop_delete")
  assert.equal((await clearLegacy(DB,a,'delete')).remaining,0)
})

test('unsafe R2 references and inconsistent legacy files stop migration before publishing bad metadata',async t=>{
  const {db,DB,setup,message}=fixture(t)
  setup()
  message(1)
  db.prepare("INSERT INTO dashboard_dot_assets VALUES(?,'other/bucket',5,NULL)").run(a)
  await assert.rejects(migrateLegacy(DB,()=>assert.fail()),/Invalid legacy Dot record/)
  db.exec("UPDATE dashboard_dot_assets SET object_key='dot/v1/valid',files='[]'")
  await assert.rejects(migrateLegacy(DB,()=>assert.fail()),/Invalid legacy Dot files/)
  assert.equal((await inspectLegacy(DB,a)).assets,1)
})
