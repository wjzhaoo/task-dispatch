'use strict';
const {registerDesktop,bindWake}=require('./service-fixture.cjs');
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {initialize,request}=require('../runtime/wizard.cjs');
const {serve}=require('./service-fixture.cjs');
const {call}=require('../runtime/desktop-client.cjs');
// [AI-added] 2026-09-15 14:13
test('repair dispatch includes the previous receipt and review trigger in both roles',async t=>{
 const x=await require('./stage-fixture.cjs').setup(t);
 x.task('A');x.register(x.definition(['A']));
 const first=await x.claim('worker');assert.match(first.prompt,/失败后的恢复/);
 fs.writeFileSync(path.join(x.workspace,'A.txt'),'first');await x.submit(first);
 const review=await x.claim('reviewer');await x.submit(review,'needs_fix');
 const repair=await x.claim('worker');assert.match(repair.prompt,/reviewHistory/);
 assert.ok(repair.prompt.includes(review.attemptId));
 fs.writeFileSync(path.join(x.workspace,'A.txt'),'fixed');await x.submit(repair);
 const again=await x.claim('reviewer');assert.ok(again.prompt.includes(review.attemptId));
 assert.match(again.prompt,/不能复用历史通过结论/);await x.submit(again);x.final(await x.claim('brain'));
});

async function setup(fn,options={}) {
  const base=fs.mkdtempSync(path.resolve('tmp/pre-review-')),root=path.join(base,'service'),workspace=path.join(base,'work');
  // [AI-added] 2026-09-15 14:16
  fs.mkdirSync(workspace);initialize(root);const s=await serve(root,typeof options==='function'?options({workspace}):options);
  try {
    const attach=role=>registerDesktop(root,{workspace,role,sessionId:crypto.randomUUID(),clientId:crypto.randomUUID(),token:crypto.randomBytes(32).toString('hex')});
    const brain=await attach('brain'),worker=await attach('worker'),reviewer=await attach('reviewer');
    const task=()=>s.store.state.projects[brain.projectId].tasks.T;
    const claim=async c=>(await call(root,c,{action:'claim'})).job;
    const submit=(c,j,verdict='pass')=>j.kind==='stage_review'?call(root,c,{action:'stage-submit',roundId:j.roundId,attemptId:j.attemptId,result:require('./stage-fixture.cjs').finalResult(j,verdict)}):call(root,c,{action:'submit',taskId:j.taskId,attemptId:j.attemptId,result:{projectId:j.projectId,taskId:j.taskId,attemptId:j.attemptId,role:j.role,summary:'evidence',...(j.role==='worker'?{status:'submitted',checks:[],unverified:[]}:{artifactId:j.artifactId,verdict,findings:verdict==='needs_fix'?[{key:'bug',message:'README missing required content'}]:[]})}});
    await require('./stage-fixture.cjs').startHttp(root,brain,reviewer);
    await call(root,brain,{action:'plan',task:{id:'T',title:'T',instructions:'write README',acceptance:'correct',allowedPaths:['README.md']}});
  await require('./stage-fixture.cjs').beginHttp(root,brain,['T']);
    const first=await claim(worker);fs.writeFileSync(path.join(workspace,'README.md'),'candidate');
    await fn({s,root,workspace,brain,worker,reviewer,task,claim,submit,first});
  // [AI-added] 2026-09-15 14:17
  } finally {await s.close();fs.rmSync(base,{recursive:true,force:true});}
}
test('online reviewer gates acceptance, returns defects, and rechecks repaired candidate',()=>setup(async x=>{
  const {root,brain,worker,reviewer,claim,submit,task,first,workspace}=x;
  await call(root,reviewer,{action:'heartbeat'});await submit(worker,first);
  assert.equal((await call(root,brain,{action:'claim'})).job,null);
  let r=await claim(reviewer);assert.equal(r.role,'reviewer');
  await assert.rejects(call(root,reviewer,{action:'plan',task:{id:'X'}}),/Only brain/);
  await submit(reviewer,r,'needs_fix');
  const repair=await claim(worker);fs.writeFileSync(path.join(workspace,'README.md'),'repaired');await submit(worker,repair);
  r=await claim(reviewer);await submit(reviewer,r);
  assert.notEqual(task().state,'accepted');
  const b=await claim(brain);assert.equal(b.role,'brain');assert.match(b.prompt,/stage.json/);
  await submit(brain,b);assert.equal(task().state,'accepted');
  assert.equal(require('../runtime/core/attempts.cjs').counts(task()).total,5);
}));
test('reviewer detach or forced recovery cannot settle an attempt during validation or pending settlement',async t=>{
  const x=await require('./stage-fixture.cjs').setup(t);
  x.task('A');x.register(x.definition(['A']));
  const worker=await x.claim('worker');
  fs.writeFileSync(path.join(x.workspace,'A.txt'),'first');await x.submit(worker);
  const review=await x.claim('reviewer'),before=x.p().bindings.reviewer;
  for(const held of [x.d.active,x.d.pendingSettlements]){
    held.set('p',{projectId:'p'});
    try{
      assert.throws(()=>x.desktop.detach(x.identities.brain,undefined,'reviewer'),/unfinished/);
      assert.throws(()=>x.desktop.attach({role:'reviewer',workspace:x.workspace,sessionId:'new-session',clientId:'new-reviewer',token:'a'.repeat(64),
        recover:true,confirmedStopped:true,replaceClientId:before.clientId}),/unfinished/);
      assert.equal(x.p().handovers?.reviewer,undefined);
      assert.deepEqual(x.p().bindings.reviewer,before);
      assert.equal(x.p().tasks.A.attempts.at(-1).settled,false);
    }finally{held.delete('p');}
  }
  await x.submit(review);x.final(await x.claim('brain'));
});
test('claimed reviewer keeps ownership without heartbeat until explicit detach',()=>setup(async x=>{
  const {root,brain,worker,reviewer,submit,claim,first,task}=x;
  await call(root,reviewer,{action:'heartbeat'});await submit(worker,first);
  const r=await claim(reviewer);
  x.s.dispatcher.reviewerPresence.get(brain.projectId).at=0;
  assert.equal(await claim(brain),null);
  await call(root,reviewer,{action:'detach'});
  await assert.rejects(submit(reviewer,r),/settled|conflicting|Invalid desktop token/);
  const notice=await claim(brain);assert.equal(notice.kind,'stage_attention');const next=await registerDesktop(root,{workspace:x.workspace,role:'reviewer',clientId:'replacement-reviewer',token:'f'.repeat(64)});await call(root,next,{action:'heartbeat'});await call(root,brain,{action:'stage-resume',roundId:notice.roundId});await submit(next,await claim(next));const b=await claim(brain);await submit(brain,b);assert.equal(task().state,'accepted');
}));
test('brain explicitly detaches a crashed reviewer, recovers review, and revokes the old token',()=>setup(async x=>{
  await call(x.root,x.reviewer,{action:'heartbeat'});await x.submit(x.worker,x.first);
  const review=await x.claim(x.reviewer);
  const brainFile=path.join(x.root,'brain-recovery.json');fs.writeFileSync(brainFile,JSON.stringify({...x.brain,data:x.root,workspace:x.workspace}));
  const exec=require('node:util').promisify(require('node:child_process').execFile);
  const detached=JSON.parse((await exec(process.execPath,[path.resolve('runtime/desktop-client.cjs'),'detach','--role','reviewer','--credential',brainFile,'--data',x.root],{windowsHide:true})).stdout);
  assert.deepEqual(detached,{detached:true,binding:'reviewer'});
  // [AI-added] 2026-09-16: The service timer may already prepare brain review before the CLI exits.
  assert.ok(['review_ready','reviewing'].includes(x.task().state));
  assert.equal(x.task().attempts.find(a=>a.id===review.attemptId).outcome,'reviewer_detached');
  assert.equal(x.task().state,'review_ready');
  await assert.rejects(x.submit(x.reviewer,review),/Invalid desktop token/);
  const notice=await x.claim(x.brain);assert.equal(notice.kind,'stage_attention');const next=await registerDesktop(x.root,{workspace:x.workspace,role:'reviewer',clientId:'replacement-reviewer',token:'f'.repeat(64)});await call(x.root,next,{action:'heartbeat'});await call(x.root,x.brain,{action:'stage-resume',roundId:notice.roundId});await x.submit(next,await x.claim(next));await x.submit(x.brain,await x.claim(x.brain));assert.equal(x.task().state,'accepted');
  await assert.rejects(call(x.root,x.worker,{action:'detach',targetRole:'reviewer'}),/Only brain/);
}));
test('missing reviewer presence blocks rather than falling back to brain',()=>setup(async x=>{
 x.s.dispatcher.reviewerPresence.clear();await x.submit(x.worker,x.first);assert.equal((await x.claim(x.brain)).kind,'stage_attention');assert.equal(x.task().attempts.some(r=>r.role==='brain'),false);
}));
// [AI-added] 2026-09-17 18:49: Verify the real brain-needs-fix to parked-worker wake path.
test('preliminary rejection wakes the parked worker for the repair attempt',()=>{let sends=0;return setup(async x=>{
  const sessionId=x.s.store.state.projects[x.brain.projectId].bindings.worker.sessionId;
  await bindWake(x.root,x.worker,{provider:'codex',threadId:sessionId,turnId:'worker-turn'});
  await x.submit(x.worker,x.first);assert.equal((await call(x.root,x.worker,{action:'park'})).parked,true);
  const review=await x.claim(x.reviewer);assert.equal(review.role,'reviewer');await x.submit(x.reviewer,review,'needs_fix');
  await x.s.monitor.wake.run();assert.equal(sends,1);const repair=(await call(x.root,x.worker,{action:'claim'})).job;assert.equal(repair.role,'worker');assert.notEqual(repair.attemptId,x.first.attemptId);
 },({workspace})=>({wakeAdapter:{forProvider:()=>({read:async binding=>({thread:{id:binding.threadId,cwd:workspace,status:{type:'idle'}},turns:[]}),send:async()=>{sends++;return {delivered:true};}})}}));});
test('connect exposes spawn instructions and reviewer connects with independent credentials',()=>setup(async x=>{
  const exec=require('node:util').promisify(require('node:child_process').execFile);
  const connect=async c=>{
    const file=path.join(x.root,c.role+'.json'),sessionId=x.s.store.state.projects[c.projectId].bindings[c.role].sessionId;
    fs.writeFileSync(file,JSON.stringify({...c,data:x.root,workspace:x.workspace,sessionId}));
    return JSON.parse((await exec(process.execPath,[path.resolve('runtime/desktop-client.cjs'),'connect','--provider','codex','--role',c.role,'--credential',file,'--session-id',sessionId,'--data',x.root],{cwd:x.workspace,windowsHide:true})).stdout);
  };
  // [AI-added] 2026-09-17 09:42
  let b=await connect(x.brain);assert.equal(b.reviewerSpawnRequired,false);assert.equal(b.reviewerInvite,undefined);
  const r=await connect(x.reviewer);assert.equal(r.role,'reviewer');assert.equal(r.reviewerOnline,true);
  b=await connect(x.brain);assert.equal(b.reviewerSpawnRequired,false);assert.equal(b.workers.length,1);
  assert.equal(b.connections.length,3);assert.ok(b.connections.every(c=>c.binding==='worker'?c.wakeEnabled===false:c.wakeEnabled===true));
  assert.equal(b.reviewerInvite,undefined);assert.deepEqual(b.workerInvites,[]);
},({workspace})=>({wakeAdapter:require('./service-fixture.cjs').fakeWake(workspace)})));
test('reviewer cannot alter its candidate to obtain a pass',()=>setup(async x=>{
  await call(x.root,x.reviewer,{action:'heartbeat'});await x.submit(x.worker,x.first);
  const r=await x.claim(x.reviewer);fs.writeFileSync(path.join(r.cwd,'README.md'),'tampered');
  await x.submit(x.reviewer,r);assert.equal(x.task().state,'blocked');assert.match(x.task().error,/changed its input/);
}));
test('transient reviewer wake read failure does not revoke an in-flight review',()=>setup(async x=>{
  await bindWake(x.root,x.reviewer,{provider:'codex',threadId:x.s.store.state.projects[x.brain.projectId].bindings.reviewer.sessionId,turnId:'test-turn'});
  await x.submit(x.worker,x.first);
  let review=(await call(x.root,x.reviewer,{action:'claim'})).job;
  if(!review){await new Promise(resolve=>setImmediate(resolve));review=(await call(x.root,x.reviewer,{action:'claim'})).job;}
  assert.ok(review);
  x.s.dispatcher.tick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(x.task().state,'reviewing');assert.equal(x.task().attempts.at(-1).id,review.attemptId);
  await x.submit(x.reviewer,review);
},({workspace})=>{let reads=0;return {wakeAdapter:{read:async binding=>{if(reads++)throw Error('temporary adapter failure');return {thread:{id:binding.threadId,cwd:workspace,status:{type:'idle'}},turns:[]};},send:async()=>({delivered:true})}};}));

test('legacy decisions use only verified receipts from that exact task and candidate',async t=>{
  const x=await require('./stage-fixture.cjs').setup(t);
  x.task('A');x.register(x.definition(['A']));
  const worker=await x.claim('worker');
  fs.writeFileSync(path.join(x.workspace,'A.txt'),'first');await x.submit(worker);
  const review=await x.claim('reviewer');await x.submit(review,'needs_fix');
  const repair=await x.claim('worker');
  x.store.change(s=>{
    const task=s.projects.p.tasks.A;
    delete task.attempts.find(a=>a.id===review.attemptId).decision;
    delete task.review;
    delete task.findings;
    delete task.preReview;
  });
  const prior=x.p().tasks.A.attempts.find(a=>a.id===review.attemptId);
  const file=x.d.receiptPath(prior.id),before=fs.readFileSync(file);
  assert.equal(x.d.priorReview('p','A',prior).findings[0].key,'bug');
  assert.equal(x.d.priorReview('p','B',prior),null);
  assert.equal(x.d.priorReview('p','A',{...prior,artifactId:'different'}),null);
  assert.equal(x.d.priorReview('p','A',{...prior,submissionHash:'mismatch'}),null);
  assert.deepEqual(fs.readFileSync(file),before);
  fs.writeFileSync(path.join(x.workspace,'A.txt'),'fixed');await x.submit(repair);
  const next=await x.claim('reviewer');
  assert.ok(next.prompt.includes(prior.id));
  assert.match(next.prompt,/修复实际缺陷/);
  assert.equal(x.p().tasks.A.attempts.find(a=>a.id===prior.id).decision,undefined);
  const receipt=JSON.parse(before);
  fs.writeFileSync(file,JSON.stringify({...receipt,reviewChanges:[{path:'tamper'}]}));
  assert.equal(x.d.priorReview('p','A',prior),null);
  fs.writeFileSync(file,JSON.stringify({...receipt,text:receipt.text+' '}));
  const history=require('../runtime/core/contracts.cjs').reviewHistory(x.p().tasks.A,1,r=>x.d.priorReview('p','A',r));
  assert.equal(history[0].missing,true);
  fs.writeFileSync(file,before);
  await x.submit(next);x.final(await x.claim('brain'));
});
