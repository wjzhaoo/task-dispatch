const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../runtime/core/storage.cjs');
const {Dispatcher}=require('../runtime/core/dispatcher.cjs');
const {Desktop}=require('../runtime/core/desktop.cjs');
const {Wake}=require('../runtime/core/wake.cjs');
function setup(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wake-test-')),workspace=path.join(root,'work');fs.mkdirSync(workspace);
 const store=new Store(path.join(root,'data'));t.after(()=>store.close());
 const d=new Dispatcher(store,{maxConcurrent:2});
 const desktop=new Desktop(d);desktop.attach({workspace,role:'worker',clientId:'worker123',token:'a'.repeat(64)});
 // These cases exercise an already-started project's wake lifecycle.
 store.change(s=>{for(const p of Object.values(s.projects))p.startup={state:'started'};});
 const identity=desktop.authenticate('a'.repeat(64));let status='idle',sends=0,fail=false;
 const adapter={read:async()=>({thread:{id:'test-thread',cwd:workspace,status:{type:status}},turns:[]}),send:async()=>{sends++;if(fail)throw Error('lost ack');return {};}};
 const wake=new Wake(desktop,adapter);
 const bind=()=>wake.bind(identity,{provider:'codex',threadId:'test-thread',turnId:'old-turn'});
 const add=()=>{d.addTask(identity.projectId,{id:'T',title:'t',instructions:'i',acceptance:'a',allowedPaths:['README.md']});require('./stage-fixture.cjs').begin(d);};
 const run=()=>store.state.projects[identity.projectId].tasks.T.attempts.at(-1);
 return {store,d,desktop,identity,wake,adapter,bind,add,run,sends:()=>sends,status:v=>status=v,fail:()=>fail=true};
}
test('CodeArts rejects malformed model at binding before reading or sending',async t=>{
 const x=setup(t);let reads=0;
 const adapter={read:async()=>{reads++;return x.adapter.read();}};
 const wake=new Wake(x.desktop,{forProvider:()=>adapter});
 const input={provider:'qoder',threadId:'test-thread'};
 await assert.rejects(wake.bind(x.identity,{...input,model:'deepseek-v4-flash-0731'}),/provider\/model/);
 assert.equal(reads,0);assert.equal(x.sends(),0);
 await wake.bind(x.identity,input);assert.equal(reads,1);
});

test('wake binding rejects explicit provider auto before adapter selection',async t=>{
 const x=setup(t);let selected=false;
 const wake=new Wake(x.desktop,{forProvider:()=>{selected=true;throw Error('must not select');}});
 await assert.rejects(wake.bind(x.identity,{threadId:'thread',turnId:'turn'}),/explicit provider/);
 await assert.rejects(wake.bind(x.identity,{provider:'auto',threadId:'thread',turnId:'turn'}),/Provider auto is not allowed/);
 assert.equal(selected,false);
});

test('committed delivery bypasses the periodic interval once, without waking on progress or rollback',async t=>{
 const x=setup(t);await x.bind();x.wake.park(x.identity);
 x.wake.next=Infinity;
 x.store.onCommit=(state,previous)=>x.wake.committed(state,previous);
 x.add();
 const wait=()=>new Promise(resolve=>setImmediate(resolve));
 await wait();await x.wake.busy;
 assert.equal(x.sends(),1);
 assert.equal(x.run().wakeNotice.status,'sent');
 for(let i=0;i<3;i++)x.store.change(s=>{s.projects[x.identity.projectId].label=i;});
 assert.throws(()=>x.store.transaction(()=>{x.store.state.projects[x.identity.projectId].paused=true;throw Error('rollback');}),/rollback/);
 await wait();assert.equal(x.sends(),1);assert.equal(x.wake.pending.size,0);
 await x.wake.close();
});

test('queued wake rechecks pause, settlement and service close before sending',async t=>{
 const x=setup(t);await x.bind();x.wake.park(x.identity);
 x.store.onCommit=(state,previous)=>x.wake.committed(state,previous);
 x.add();x.d.pause(x.identity.projectId,true);
 await new Promise(resolve=>setImmediate(resolve));await x.wake.busy;assert.equal(x.sends(),0);
 x.d.pendingSettlements.set('receipt',{projectId:x.identity.projectId});
 x.d.pause(x.identity.projectId,false);
 await new Promise(resolve=>setImmediate(resolve));assert.equal(x.sends(),0);
 x.d.pendingSettlements.clear();x.wake.tick();await x.wake.close();
 await new Promise(resolve=>setImmediate(resolve));assert.equal(x.sends(),0);
});

test('park does not poll models; sends once only after target idle, claim disarms',async t=>{
 const x=setup(t);await x.bind();assert.equal(x.wake.park(x.identity).parked,true);
 assert.match(x.store.state.projects[x.identity.projectId].bindings.worker.armedAt,/^\d{4}-/);
 x.add();x.d.tick();x.status('active');await x.wake.run();assert.equal(x.sends(),0);
 x.status('idle');await x.wake.run();await x.wake.run();assert.equal(x.sends(),1);assert.equal(x.run().wakeNotice.status,'sent');
 assert.ok(x.desktop.claim(x.identity));assert.equal(x.store.state.projects[x.identity.projectId].bindings.worker.armed,false);assert.equal(x.store.state.projects[x.identity.projectId].bindings.worker.armedAt,undefined);
});
test('lost acknowledgement never blindly resends; restart sending is reconciled',async t=>{
 const x=setup(t);await x.bind();x.wake.park(x.identity);x.add();x.d.tick();x.fail();await x.wake.run();await x.wake.run();assert.equal(x.sends(),1);assert.equal(x.run().wakeNotice.status,'uncertain');
 x.store.change(s=>{s.projects[x.identity.projectId].tasks.T.attempts.at(-1).wakeNotice.status='sending';});
 const marker=x.run().wakeNotice.marker;
 x.adapter.read=async()=>({thread:{status:{type:'idle'}},turns:[{items:[{type:'userMessage',content:[{text:marker}]}]}]});
 const restarted=new Wake(x.desktop,x.adapter);await restarted.run();assert.equal(x.run().wakeNotice.status,'sent');assert.equal(x.sends(),1);
});
test('binding workspace mismatch rejected, park with pending job returns it directly',async t=>{
 const x=setup(t);const old=x.adapter.read;x.adapter.read=async()=>({thread:{id:'test-thread',cwd:'X:/wrong'}});await assert.rejects(x.bind(),/workspace/);x.adapter.read=old;
 await x.bind();x.add();assert.ok(x.wake.park(x.identity).job);await x.wake.run();assert.equal(x.sends(),0);
});

test('settled submission persists standby even when the model ends before another command',async t=>{
 const x=setup(t);await x.bind();x.add();
 const j=x.desktop.claim(x.identity);
 const result={projectId:j.projectId,taskId:j.taskId,attemptId:j.attemptId,role:'worker',status:'submitted',summary:'No file changes',checks:[],unverified:[]};
 const reply=x.desktop.submit(x.identity,{taskId:j.taskId,attemptId:j.attemptId,result});
 assert.equal(reply.nextAction,'standby');assert.equal(reply.parked,true);
 assert.equal(x.desktop.status(x.identity).connections[0].wakeEnabled,true);
 const saved=JSON.parse(fs.readFileSync(x.store.file,'utf8')).projects[j.projectId].bindings.worker;
 assert.equal(saved.armed,true);
 const duplicate=x.desktop.submit(x.identity,{taskId:j.taskId,attemptId:j.attemptId,result});
 assert.equal(duplicate.duplicate,true);assert.equal(duplicate.parked,true);
 assert.equal(x.store.state.projects[j.projectId].bindings.worker.armedAt,saved.armedAt);
 assert.equal(x.wake.park(x.identity).parked,true);
 assert.equal(x.desktop.status(x.identity).connections[0].armed,true);
 assert.equal(x.desktop.status(x.identity).connections[0].wakeState,'standby_authorized');
 assert.match(x.desktop.status(x.identity).connections[0].armedAt,/^\d{4}-/);
 await Promise.all([...x.d.active.values()].map(a=>a.promise));
});

test('a pause preserves a claimed attempt, and a blocked receipt arms its owner for one retry',async t=>{
 const x=setup(t);await x.bind();x.wake.park(x.identity);x.add();
 const job=x.desktop.claim(x.identity),p=()=>x.store.state.projects[job.projectId];
 await Promise.all([...x.d.active.values()].map(a=>a.promise));
 x.d.pause(job.projectId,true);
 const paused=x.wake.park(x.identity);
 assert.equal(paused.parked,false);assert.equal(p().bindings.worker.armed,false);
 assert.equal(x.run().claimedBy,x.identity.clientId);assert.equal(x.run().id,job.attemptId);
 const result={projectId:job.projectId,taskId:job.taskId,attemptId:job.attemptId,role:'worker',status:'blocked',summary:'缺少输入',checks:[],unverified:[]};
 const input={taskId:job.taskId,attemptId:job.attemptId,result};
 const receipt=x.desktop.submit(x.identity,input);
 assert.equal(receipt.nextAction,'attention');assert.equal(receipt.parked,true);assert.equal(p().tasks.T.state,'blocked');
 await x.wake.run();assert.equal(x.sends(),0);
 x.d.pause(job.projectId,false);x.d.retry(job.projectId,job.taskId,false,'已补齐输入');x.d.tick();
 await Promise.all([...x.d.active.values()].map(a=>a.promise));
 await x.wake.run();await x.wake.run();assert.equal(x.sends(),1);
 const retry=x.desktop.claim(x.identity);assert.notEqual(retry.attemptId,job.attemptId);
 assert.equal(x.desktop.submit(x.identity,input).parked,undefined);assert.equal(p().bindings.worker.armed,false);
 assert.equal(x.desktop.claim(x.identity).attemptId,retry.attemptId);
});

test('Web Continue wakes an interrupted Codex owner once with the same attempt and waits for host idle',async t=>{
 const x=setup(t);await x.bind();x.wake.park(x.identity);x.add();
 const job=x.desktop.claim(x.identity),p=()=>x.store.state.projects[job.projectId];
 await x.wake.run();assert.equal(x.sends(),0);
 x.d.pause(job.projectId,true);await x.wake.run();assert.equal(x.sends(),0);
 x.status('active');x.d.pause(job.projectId,false);x.d.pause(job.projectId,false);
 await x.wake.run();assert.equal(x.sends(),0);
 x.status('idle');await Promise.all([x.wake.run(),x.wake.run()]);await x.wake.run();
 assert.equal(x.sends(),1);assert.equal(p().resumeWake.status,'sent');
 assert.equal(p().bindings.worker.armed,false);assert.equal(x.run().claimedBy,x.identity.clientId);
 assert.equal(x.desktop.claim(x.identity).attemptId,job.attemptId);assert.equal(p().resumeWake,undefined);
 assert.equal(p().tasks.T.attempts.length,1);
});

test('a manual reclaim during the host check cancels the pending Web Continue notice',async t=>{
 const x=setup(t);await x.bind();x.wake.park(x.identity);x.add();
 const job=x.desktop.claim(x.identity);x.d.pause(job.projectId,true);x.d.pause(job.projectId,false);
 const read=x.adapter.read;
 x.adapter.read=async()=>{assert.equal(x.desktop.claim(x.identity).attemptId,job.attemptId);return read();};
 await x.wake.run();assert.equal(x.sends(),0);
});

test('a lost reply to a Continue notice preserves ownership and does not resend on restart',async t=>{
 const x=setup(t);await x.bind();x.wake.park(x.identity);x.add();
 const job=x.desktop.claim(x.identity);x.d.pause(job.projectId,true);x.d.pause(job.projectId,false);
 x.fail();await x.wake.run();
 const notice=x.store.state.projects[job.projectId].resumeWake;
 assert.equal(notice.status,'uncertain');assert.equal(x.sends(),1);
 const restarted=new Wake(x.desktop,x.adapter);
 await restarted.run();assert.equal(x.sends(),1);
 const read=x.adapter.read;
 x.adapter.read=async()=>({...await read(),turns:[{items:[{type:'userMessage',content:[{text:notice.marker}]}]}]});
 await restarted.run();
 assert.equal(x.store.state.projects[job.projectId].resumeWake.status,'sent');
 assert.equal(x.run().claimedBy,x.identity.clientId);assert.equal(x.sends(),1);
});

// [AI-added] 2026-09-17 18:47: Cover the delivered-but-unclaimed repair wake gap.
test('an unclaimed task gets one automatic reminder and then becomes stalled',async t=>{
 const x=setup(t);await x.bind();assert.equal(x.wake.park(x.identity).parked,true);x.add();x.d.tick();
 const old=new Date(Date.now()-120000).toISOString();
 x.store.change(s=>{s.projects[x.identity.projectId].tasks.T.attempts.at(-1).wakeNotice={status:'sent',at:old,marker:'TASK-DISPATCH-WAKE:initial'};});
 await x.wake.run();assert.equal(x.sends(),1);assert.equal(x.run().wakeNotice.reminder.status,'sent');assert.equal(x.run().wakeNotice.claimStatus,'reminded');
 x.store.change(s=>{s.projects[x.identity.projectId].tasks.T.attempts.at(-1).wakeNotice.reminder.at=old;});
 await x.wake.run();await x.wake.run();assert.equal(x.sends(),1);assert.equal(x.run().wakeNotice.claimStatus,'stalled');assert.match(x.run().wakeNotice.error,/unclaimed/);
});

// [AI-added] 2026-09-19: A reminder whose marker never shows up must not be resent on every tick,
// and the grace anchor must stay on the first attempt so the escalation still fires.
test('an unconfirmed reminder is not resent and the grace anchor never moves',async t=>{
 const x=setup(t);await x.bind();x.wake.park(x.identity);x.add();x.d.tick();
 const old=new Date(Date.now()-120000).toISOString();
 x.store.change(s=>{s.projects[x.identity.projectId].tasks.T.attempts.at(-1).wakeNotice={status:'sent',at:old,marker:'TASK-DISPATCH-WAKE:initial'};});
 await x.wake.run();assert.equal(x.sends(),1);assert.equal(x.run().wakeNotice.reminder.status,'sent');
 const anchored=x.run().wakeNotice.reminder.at;
 await x.wake.run();await x.wake.run();await x.wake.run();
 assert.equal(x.sends(),1);assert.equal(x.run().wakeNotice.reminder.at,anchored);assert.equal(x.run().wakeNotice.claimStatus,'reminded');
 x.store.change(s=>{s.projects[x.identity.projectId].tasks.T.attempts.at(-1).wakeNotice.reminder.at=old;});
 await x.wake.run();assert.equal(x.sends(),1);assert.equal(x.run().wakeNotice.claimStatus,'stalled');
});

// [AI-added] 2026-09-19: A host that acknowledges but never records the reminder must surface an
// actionable stall reason instead of retrying forever.
test('a reminder the host never recorded stalls with an actionable reason',async t=>{
 const x=setup(t);await x.bind();x.wake.park(x.identity);x.add();x.d.tick();
 const old=new Date(Date.now()-120000).toISOString();
 x.store.change(s=>{s.projects[x.identity.projectId].tasks.T.attempts.at(-1).wakeNotice={status:'sent',at:old,marker:'TASK-DISPATCH-WAKE:initial'};});
 x.fail();
 await x.wake.run();assert.equal(x.run().wakeNotice.reminder.status,'uncertain');assert.match(x.run().wakeNotice.reminder.error,/lost ack/);
 x.store.change(s=>{s.projects[x.identity.projectId].tasks.T.attempts.at(-1).wakeNotice.reminder.lastAttemptAt=old;});
 await x.wake.run();assert.equal(x.sends(),1);assert.equal(x.run().wakeNotice.claimStatus,'stalled');
 assert.match(x.run().wakeNotice.error,/never appeared in its session history/);
});

// [AI-added] 2026-09-17 20:23: A hung host API call must not retain Wake.busy forever.
test('a read timeout frees the scheduler but the host stays locked until the adapter actually settles',async t=>{
 const x=setup(t);await x.bind();x.wake.park(x.identity);x.add();x.d.tick();const healthy=x.adapter.read;x.wake.readTimeoutMs=40;let finish;x.adapter.read=()=>new Promise(resolve=>{finish=resolve;});
 await x.wake.run();assert.match(x.run().wakeNotice.error,/Host read timed out/);assert.equal(x.sends(),0);
 let reads=0;x.adapter.read=async()=>{reads++;return healthy();};
 await x.wake.run();assert.equal(reads,0);assert.equal(x.sends(),0);
 assert.equal(x.wake.hostGate.timedOut,true);
 finish();await new Promise(resolve=>setImmediate(resolve));
 x.wake.readTimeoutMs=1000;await x.wake.run();
 assert.equal(reads,1);assert.equal(x.sends(),1);assert.equal(x.run().wakeNotice.status,'sent');
});

// [AI-added] 2026-09-17 20:23: A timed-out send is uncertain and never blindly repeated.
test('hung host sends time out as uncertain without freezing later wake ticks',async t=>{
 const x=setup(t);await x.bind();x.wake.park(x.identity);x.add();x.d.tick();x.wake.sendTimeoutMs=40;let finish;x.adapter.send=()=>new Promise(resolve=>{finish=resolve;});
 await x.wake.run();assert.equal(x.run().wakeNotice.status,'uncertain');assert.match(x.run().wakeNotice.error,/Host send timed out/);
 await x.wake.run();assert.equal(x.run().wakeNotice.status,'uncertain');
 assert.equal(x.d.work.hostWrites,1);
 finish({});await new Promise(resolve=>setImmediate(resolve));
 assert.equal(x.d.work.hostWrites,0);
 assert.equal(x.run().wakeNotice.status,'uncertain');
});

test('reachable MiMo reviewer stays online and a transient wrong-workspace read does not revoke ownership',async t=>{
 const x=setup(t);
 x.desktop.attach({workspace:x.store.state.projects[x.identity.projectId].workspace,role:'reviewer',clientId:'reviewer123',token:'b'.repeat(64),sessionId:'mimo-reviewer'});
 const identity=x.desktop.authenticate('b'.repeat(64));
 let cwd=x.store.state.projects[identity.projectId].workspace;
 const adapter={read:async()=>({thread:{id:'mimo-reviewer',cwd,reachable:true,status:{type:'unknown'}},turns:[]})};
 const wake=new Wake(x.desktop,{forProvider:()=>adapter});
 await wake.bind(identity,{provider:'mimo',threadId:'mimo-reviewer',model:'test/model'});
 assert.equal(wake.park(identity).parked,true);
 const pre=require('../runtime/core/pre-review.cjs');
 x.d.reviewerPresence.get(identity.projectId).at=0;
 await wake.run();assert.equal(pre.online(x.d,x.store.state.projects[identity.projectId]),true);
 x.d.reviewerPresence.get(identity.projectId).at=0;cwd='X:/wrong';
 await wake.run();assert.equal(pre.online(x.d,x.store.state.projects[identity.projectId]),true);
});

test('waiting for authorization avoids repeat reviewer probes, retaining the restart check',async t=>{
 const x=setup(t),id=x.identity.projectId,workspace=x.store.state.projects[id].workspace;
 x.store.change(s=>{s.projects[id].startup={state:'waiting'};});
 x.desktop.attach({workspace,role:'reviewer',clientId:'reviewer123',token:'b'.repeat(64),sessionId:'review-session'});
 const reviewer=x.desktop.authenticate('b'.repeat(64));
 let calls=0;
 const adapter={read:async()=>{calls++;return {thread:{id:'review-session',cwd:workspace,status:{type:'idle'}},turns:[]};}};
 const wake=new Wake(x.desktop,adapter);
 await wake.bind(reviewer,{provider:'codex',threadId:'review-session',turnId:'current'});
 assert.equal(wake.park(reviewer).parked,true);
 await wake.run();await wake.run();assert.equal(calls,1);
 x.d.reviewerPresence.clear();
 const restarted=new Wake(x.desktop,adapter);
 await restarted.run();await restarted.run();assert.equal(calls,2);
 assert.equal(require('../runtime/core/pre-review.cjs').online(x.d,x.store.state.projects[id]),true);
 x.store.change(s=>{s.projects[id].startup={state:'started'};});
 await restarted.run();assert.equal(calls,3);
 await wake.close();await restarted.close();
});
