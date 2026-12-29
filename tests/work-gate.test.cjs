'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {Store,read,atomic}=require('../runtime/core/storage.cjs');
const {Dispatcher}=require('../runtime/core/dispatcher.cjs');
const {Desktop}=require('../runtime/core/desktop.cjs');
const {peers}=require('./stage-fixture.cjs');
const stages=require('../runtime/core/stage-review.cjs');

function services(t) {
  fs.mkdirSync(path.resolve('tmp'),{recursive:true});
  const temp=fs.mkdtempSync(path.resolve('tmp/work-gate-')),home=path.join(temp,'user');
  const open=new Set();
  t.after(async()=>{
    for (const d of open) {await d.stop();d.store.close();}
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:5});
  });
  return function make(id,workspace=path.join(temp,'shared')) {
    fs.mkdirSync(workspace,{recursive:true});
    const store=new Store(path.join(temp,id)),d=new Dispatcher(store,{maxConcurrent:16},{home});
    open.add(d);
    const desktop=new Desktop(d),p=()=>store.state.projects[id];
    if(!p())d.addProject({id,workspace,mode:'desktop'});
    const worker={projectId:id,role:'worker',clientId:'worker-'+id};
    if(!p().bindings?.worker)desktop.attach({...worker,workspace,token:'a'.repeat(64)});
    const {brain}=peers(desktop,id);
    if(!p().tasks.T){
      require('../runtime/core/startup.cjs').start(desktop,brain,{confirmed:true});
      d.pause(id,true);
      desktop.plan(brain,{id:'T',title:'T',instructions:'update',acceptance:'tested',allowedPaths:['shared.txt']});
      stages.register(desktop,brain,{stageId:'s',roundId:'r',milestone:'m',acceptance:'ok',members:[{taskId:'T'}]});
    }
    d.recover();
    const drain=async()=>{ d.tick();await Promise.all([...d.active.values()].map(v=>v.promise)); };
    return {id,store,d,desktop,worker,brain,p,workspace,drain,async close(){await d.stop();store.close();open.delete(d);}};
  };
}

test('two services on one workspace serialize through claim, pause, restart and an uncertain receipt',async t=>{
  const make=services(t);
  const first=make('one'),other=make('two');
  first.d.pause(first.id,false);
  await first.drain();
  const job=first.desktop.claim(first.worker);
  assert.equal(job.taskId,'T');
  const owner=read(first.d.work.file);
  let starts=0;
  const snapshot=other.d.createSnapshot.bind(other.d);
  other.d.createSnapshot=(...args)=>{starts++;return snapshot(...args);};
  other.d.pause(other.id,false);
  first.d.pause(first.id,true);
  for(let i=0;i<3;i++)await other.drain();
  assert.equal(starts,0);
  assert.equal(other.desktop.claim(other.worker),null);
  assert.match(other.desktop.status(other.worker).dispatch.reason,/等待/);
  assert.deepEqual(read(other.d.work.file),owner);
  first.store.change(s=>{delete s.projects.one.tasks.T.attempts.at(-1).delivery;});
  await first.close();
  await other.drain();assert.equal(starts,0);
  const current=make('one');
  assert.equal(current.p().tasks.T.state,'uncertain');
  assert.throws(()=>current.d.retry('one','T',false),/stopped/);
  await other.drain();assert.equal(starts,0);
  current.d.retry('one','T',true);current.d.tick();
  await other.drain();
  assert.equal(other.desktop.claim(other.worker).taskId,'T');
  assert.equal(starts,1);
  await other.drain();assert.equal(starts,1);
});

test('pending settlement and unknown ownership never expire into an overlapping execution',async t=>{
  const make=services(t),one=make('one'),two=make('two');
  one.d.work.require('one');
  one.d.pendingSettlements.set('pending',{projectId:'one',exhausted:true});
  one.d.work.refresh();assert.equal(two.d.work.enter('two'),false);
  one.d.pendingSettlements.clear();one.d.work.refresh();
  const file=two.d.work.file;
  fs.writeFileSync(file,'{');
  two.d.pause('two',false);
  await two.drain();
  assert.equal(two.p().tasks.T.attempts.length,0);
  assert.equal(fs.readFileSync(file,'utf8'),'{');
  fs.unlinkSync(file);
  const registry=path.join(two.d.work.index,'service-registry.json');
  atomic(registry,{version:2,services:{old:{root:one.store.root}},projects:{}});
  atomic(path.join(one.store.root,'endpoint.json'),{pid:process.pid,port:1});
  await two.drain();
  assert.equal(two.p().tasks.T.attempts.length,0);
  assert.match(two.d.work.reason('two'),/未参与文件互斥/);
});

test('only the matching active service may release a lock, even on another path',async t=>{
  const make=services(t),one=make('one'),two=make('two',path.join(one.workspace,'nested'));
  one.d.work.require('one');
  const file=one.d.work.file,foreign={...read(file),token:'changed'};
  atomic(file,foreign);
  one.d.work.refresh();
  assert.equal(two.d.work.enter('two'),false);
  assert.deepEqual(read(file),foreign);
  assert.equal(one.d.work.enter('one'),false);
});

test('a competing service winning the atomic link prevents any preparation by the loser',async t=>{
  const make=services(t),one=make('one'),two=make('two');
  const original=fs.linkSync;
  let intercepted=0;
  const race=t.mock.method(fs,'linkSync',function(src,dst){
    if(dst===one.d.work.file && !intercepted++){
      assert.equal(two.d.work.enter('two'),true);
    }
    return original(src,dst);
  });
  let count=0;
  const create=one.d.createSnapshot.bind(one.d);
  one.d.createSnapshot=(...args)=>{count++;return create(...args);};
  one.d.pause('one',false);
  try { await one.drain(); } finally { race.mock.restore(); }
  assert.equal(count,0);
  assert.equal(read(one.d.work.file).projectId,'two');
  two.d.work.refresh();
  await one.drain();await one.drain();
  assert.equal(count,1);
  assert.equal(one.desktop.claim(one.worker).taskId,'T');
});

test('a timed-out host mutation excludes other services and cannot authorize stale queued operations',async t=>{
  const make=services(t),one=make('one'),two=make('two');
  const {Wake}=require('../runtime/core/wake.cjs');
  const {send,read:probe}=require('../runtime/core/host-call.cjs');
  const {repairHost}=require('../packages/session-wake/core/delivery.cjs');
  let finish,calls=0;
  const held=new Wake(one.desktop,{send:()=>new Promise(r=>{finish=r;})});
  const other=new Wake(two.desktop,{read:async()=>++calls,repairBridge:async()=>++calls});
  one.d.work.require(one.id);
  await assert.rejects(send(held.forProvider('codex'),{},'mock',60),/timed out/);
  one.d.work.refresh();
  assert.equal(two.d.work.enter(two.id),false);
  await assert.rejects(probe(other.forProvider('codex'),{},40),/timed out/);
  await assert.rejects(repairHost(other.forProvider('codex'),{restartable:true},40),/timed out/);
  assert.equal(calls,0);
  finish({});
  await new Promise(r=>setImmediate(r));
  assert.equal(two.d.work.enter(two.id),true);
  assert.equal(await probe(other.forProvider('codex'),{},1000),1);
  assert.equal(calls,1);
  await held.close();await other.close();
});

test('an active brain cannot be replaced silently or start planning during a worker attempt',async t=>{
  const make=services(t),x=make('one'),other=make('two');
  const activities=require('../runtime/core/brain-activities.cjs');
  const start=id=>activities.start(x.desktop,x.brain,{kind:'planning',source:'planning',activityId:id});
  start('first');
  x.d.pause('one',false);other.d.pause('two',false);
  await x.drain();await other.drain();
  assert.equal(x.p().tasks.T.attempts.length,0);
  assert.equal(other.p().tasks.T.attempts.length,0);
  const next={workspace:x.workspace,role:'brain',clientId:'successor',token:'f'.repeat(64),
    sessionId:'verified-session',replaceClientId:x.brain.clientId};
  assert.equal(x.desktop.attach(next).handoverPending,true);
  assert.equal(x.p().bindings.brain.clientId,x.brain.clientId);
  activities.end(x.desktop,x.brain,{activityId:'first'});
  await x.drain();
  assert.equal(x.p().bindings.brain.clientId,'successor');
  const brain=x.desktop.authenticate(next.token);
  assert.ok(x.desktop.claim(x.worker));
  assert.throws(()=>activities.start(x.desktop,brain,{kind:'planning',source:'planning'}),/still running/);
  assert.equal(x.p().tasks.T.attempts.length,1);
  await other.drain();
  assert.equal(other.p().tasks.T.attempts.length,0);
});

test('unresolved legacy work blocks dispatch even when its service is offline',async t=>{
  const make=services(t),one=make('one'),two=make('two');
  const root=one.store.root;
  await one.close();
  const file=path.join(root,'state.json'),state=read(file);
  state.projects.one.tasks.T.state='uncertain';
  atomic(file,state);
  atomic(path.join(two.d.work.index,'service-registry.json'),{version:2,services:{one:{root}},projects:{}});
  two.d.pause('two',false);
  await two.drain();
  assert.equal(two.p().tasks.T.attempts.length,0);
  assert.match(two.d.work.reason('two'),/离线/);
  const endpoint=path.join(root,'endpoint.json');
  // A crash can leave a stale endpoint alongside the old state.
  const departed=require('node:child_process').spawnSync(process.execPath,['-e','process.exit(0)']);
  assert.equal(departed.status,0);
  for (const extra of [{},{workProtocol:1}]) {
    atomic(endpoint,{pid:departed.pid,port:1,...extra});
    await two.drain();
    assert.equal(two.p().tasks.T.attempts.length,0);
    assert.match(two.d.work.reason('two'),/离线/);
  }
  atomic(endpoint,{pid:0,port:1});
  await two.drain();
  assert.equal(two.p().tasks.T.attempts.length,0);
  assert.match(two.d.work.reason('two'),/无法核实服务进程/);
});

test('manual cleanup and background cleanup cannot bypass the active owner',async t=>{
  const make=services(t),a=make('one'),b=make('two');
  a.d.pause('one',false);await a.drain();
  const maintenance=require('../runtime/core/maintenance.cjs');
  for(const x of [a,b]) {
    const preview=maintenance.plan(x.d);
    assert.equal(maintenance.apply(x.d,preview.previewId,Date.now(),true),null);
    assert.throws(()=>maintenance.apply(x.d,preview.previewId),/暂缓|等待/);
  }
  assert.equal(read(a.d.work.file).projectId,'one');
});

test('doctor never exposes tokens or unlocks a dead host, and new probes stop immediately',async t=>{
  const make=services(t),x=make('one');
  const {execFileSync,spawnSync}=require('node:child_process');
  const {Wake}=require('../runtime/core/wake.cjs');
  const {read:probe}=require('../runtime/core/host-call.cjs');
  require('../runtime/core/config.cjs').initialize(x.store.root);
  x.d.work.require('one');
  const home=path.dirname(x.d.work.index), work=read(x.d.work.file);
  const departed=spawnSync(process.execPath,['-e','process.exit(0)'],{windowsHide:true});
  assert.equal(departed.status,0);
  const file=path.join(x.d.work.index,'managed-host.json');
  const host={token:require('node:crypto').randomUUID(),pid:departed.pid,writing:true,root:x.store.root};
  atomic(file,host);
  const runDoctor=()=>execFileSync(process.execPath,['runtime/cli.cjs','doctor','--data',x.store.root],
    {encoding:'utf8',env:{...process.env,HOME:home,USERPROFILE:home},windowsHide:true});
  const text=runDoctor(),result=JSON.parse(text);
  assert.ok(!text.includes(work.token) && !text.includes(host.token));
  assert.equal(result.records.find(r=>r.name==='managed-work.json').projectId,x.id);
  assert.equal(result.records.find(r=>r.name==='managed-host.json').pidReachable,false);
  let calls=0;
  const wake=new Wake(x.desktop,{read:async()=>++calls});
  await assert.rejects(probe(wake.forProvider('codex'),{},1000),/doctor/);
  assert.deepEqual(read(file),host);
  assert.throws(()=>x.d.work.recover(),/旧宿主/);
  fs.writeFileSync(file,'{');
  assert.equal(JSON.parse(runDoctor()).records.find(r=>r.name==='managed-host.json').state,'unreadable');
  await assert.rejects(probe(wake.forProvider('codex'),{},1000),/损坏/);
  assert.equal(calls,0);
  assert.equal(fs.readFileSync(file,'utf8'),'{');
  await wake.close();
});
