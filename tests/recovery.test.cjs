'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {setup} = require('./stage-fixture.cjs');
const lifecycle = require('../runtime/core/lifecycle.cjs');
const activities = require('../runtime/core/brain-activities.cjs');

function manualReset(x, taskId) {
  return lifecycle.apply({d:x.d,monitor:{wake:{busy:false}}}, {
    action:'reset-task', projectId:'p', taskId, resetDependents:true, reason:'reset from console',
    confirmed:true, confirmedStopped:true, confirmText:taskId
  });
}

async function stageBlock(x) {
  x.task('A');
  x.register(x.definition(['A']));
  const worker = await x.claim('worker');
  fs.writeFileSync(path.join(x.workspace, 'A.txt'),'first');
  await x.submit(worker);
  const reviewer = await x.claim('reviewer');
  x.d.reviewerPresence.clear();
  await x.submit(reviewer);
  const job = await x.claim('brain');
  assert.equal(job.kind,'stage_attention');
  require('../runtime/core/pre-review.cjs').touch(x.d,x.identities.reviewer);
  return job;
}

test('manual reset retires the old stage alert, not another brain activity; replanning dispatches exactly once',async t=>{
  const x=await setup(t);
  const job=await stageBlock(x);
  const other=activities.start(x.desktop,x.identities.brain,{kind:'other',source:'manual-inspection'});
  const old=Object.values(x.p().brainActivities).find(a=>a.source==='stage:'+job.alertId);
  manualReset(x,'A');
  assert.equal(x.p().paused,true);
  assert.ok(x.p().brainActivities[old.id].settledAt);
  assert.ok(!x.p().brainActivities[other.activityId].settledAt);
  x.d.pause('p',false);
  assert.equal((await x.claim('brain')).kind,'planning');
  x.register(x.definition(['A'],'R2','replacement'));
  assert.equal(await x.claim('worker'),null);
  activities.end(x.desktop,x.identities.brain,other);
  const next=await x.claim('worker');
  assert.equal(next.taskId,'A');
  assert.equal((await x.claim('worker')).attemptId,next.attemptId);
  assert.equal(x.p().tasks.A.attempts.length,1);
});

test('startup repairs proven stale locks from old resets and leaves unmatched troubleshooting intact', async t=>{
  const x=await setup(t);
  const job=await stageBlock(x);
  const old=Object.values(x.p().brainActivities).find(a=>a.source==='stage:'+job.alertId);
  x.store.change(s=>{s.projects.p.tasks.A.attention={id:'retired-alert'};});
  manualReset(x,'A');
  x.store.change(s=>{
    const a=s.projects.p.brainActivities;
    a[old.id]=old;
    a.stray={...old,id:'stray',source:'attention:retired-alert'};
    a.live={...old,id:'live',source:'stage:unrelated'};
  });
  x.d.recover();
  const a=x.p().brainActivities;
  assert.ok(a[old.id].settledAt);
  assert.ok(a.stray.settledAt);
  assert.equal(a.live.settledAt,undefined);
  const events=()=>x.store.state.events.filter(e=>e.reason==='reset_reconciled');
  assert.equal(events().length,2);
  lifecycle.recoverActivities(x.store,x.p());
  assert.equal(events().length,2);
});

const inspect = (x, job) => x.desktop.recoveryPreview(x.identities.brain,{alertId:job.alertId || job.attemptId});
const recover = (x, request) => x.desktop.recover(x.identities.brain,request);
const requestFor = (view, options={}) => ({alertId:view.alertId,previewId:view.previewId,
  mode:view.recommendedMode,reason:'核实故障后继续执行',...options});

async function submitResult(x,j,fields) {
  const result={projectId:'p',taskId:j.taskId,attemptId:j.attemptId,role:j.role,summary:'blocked',
    ...(j.role==='worker'?{status:'submitted',checks:[],unverified:[]}:{artifactId:j.artifactId,verdict:'blocked',findings:[]}),...fields};
  const payload={taskId:j.taskId,attemptId:j.attemptId,result};
  x.desktop.submit(x.identities[j.role],payload);
  await x.drain();
  return payload;
}

async function workerBlock(x,options={},drafts) {
  x.task('A',options);
  drafts?.();
  x.register(x.definition(['A']));
  const worker=await x.claim('worker');
  fs.writeFileSync(path.join(x.workspace,'A.txt'),'original');
  const payload=await submitResult(x,worker,{status:'blocked',summary:'调整本阶段可写范围'});
  const job=await x.claim('brain');
  assert.equal(job.kind,'task_attention');
  return {job,payload};
}

async function reviewBlock(x,blockKind) {
  x.task('A');
  x.register(x.definition(['A']));
  const worker=await x.claim('worker');
  fs.writeFileSync(path.join(x.workspace,'A.txt'),'first');
  await x.submit(worker);
  const reviewer=await x.claim('reviewer');
  await submitResult(x,reviewer,{blockKind});
  return reviewer;
}

test('a claimed review block goes to a new worker exactly once across retries, never back to the old artifact',async t=>{
  const x=await setup(t);
  const old=await reviewBlock(x,'review');
  const alertId=x.p().tasks.A.attention.id;
  assert.throws(()=>inspect(x,{alertId}),/Claim/);
  const source='attention:'+alertId;
  assert.throws(()=>activities.start(x.desktop,x.identities.brain,{kind:'troubleshooting',source,
    activityId:activities.autoId(x.identities.brain,source)}),/reserved for claim/);
  for(const role of ['worker','reviewer']) {
    assert.throws(()=>x.desktop.recoveryPreview(x.identities[role],{alertId}),/Only brain/);
    assert.throws(()=>x.desktop.recover(x.identities[role],{alertId}),/Only brain/);
  }
  const view=inspect(x,await x.claim('brain'));
  assert.equal(view.recommendedMode,'retry-worker');
  assert.equal(view.tasks[0].artifactId,old.artifactId);
  assert.throws(()=>recover(x,requestFor(view,{mode:'retry-review'})),/not available/);
  const request=requestFor(view);
  const responses=Array.from({length:4},()=>recover(x,request));
  assert.deepEqual(responses.map(r=>r.duplicate),[false,true,true,true]);
  assert.equal(new Set(responses.map(r=>r.recoveryId)).size,1);
  assert.equal(responses[0].nextRole,'worker');
  assert.throws(()=>recover(x,{...request,reason:'other'}),/Conflicting/);
  const worker=await x.claim('worker');
  assert.equal(worker.attemptId,responses[0].attemptId);
  assert.ok(worker.prompt.includes(request.reason));
  assert.equal(x.p().recoveryHistory.length,1);
  assert.equal(x.p().tasks.A.attempts.length,3);
  assert.equal(await x.claim('reviewer'),null);
  fs.writeFileSync(path.join(x.workspace,'A.txt'),'fixed');
  await x.submit(worker);
  const next=await x.claim('reviewer');
  assert.notEqual(next.artifactId,old.artifactId);
  await x.submit(next);
  const final=await x.claim('brain');
  assert.equal(final.kind,'stage_review');
  x.final(final);
  assert.equal(x.p().tasks.A.state,'accepted');
});

test('only a restored review environment may use retry-review with the previous artifact',async t=>{
  const x=await setup(t), old=await reviewBlock(x,'environment');
  const view=inspect(x,await x.claim('brain'));
  assert.equal(view.recommendedMode,'retry-review');
  assert.throws(()=>recover(x,requestFor(view)),/environment evidence/);
  const r=recover(x,requestFor(view,{environmentEvidence:'验证目录已恢复'}));
  assert.equal(r.nextRole,'reviewer');
  const next=await x.claim('reviewer');
  assert.equal(next.artifactId,old.artifactId);
  assert.notEqual(next.attemptId,old.attemptId);
});

const changeScope = (source='brain',extra={})=>({taskId:'A',source,evidence:'核对目标说明和路径来源',
  allowedPaths:['A.txt','IconThumbnailService.cpp'],...extra});

test('rebuild reuses the approved goal, preserves budgets and never accepts a pre-reset receipt',async t=>{
  const x=await setup(t);
  x.task('Other');
  const {job,payload}=await workerBlock(x,{maxAttempts:9},()=>x.task('Later',{dependsOn:['A']}));
  const view=inspect(x,job);
  assert.deepEqual(view.rebuildTasks,['A','Later']);
  const req=requestFor(view,{mode:'rebuild',revisions:[changeScope()]});
  const response=recover(x,req);
  assert.equal(response.state,'applied');
  const worker=await x.claim('worker');
  assert.equal(worker.taskId,'A');
  assert.equal(worker.attemptId,response.attemptId);
  assert.ok(worker.prompt.includes('IconThumbnailService.cpp'));
  const p=x.p(), a=p.tasks.A;
  assert.equal(a.contractRevision,2);
  assert.equal(a.maxAttempts,9);
  assert.equal(a.instructionHistory[0].contractRevision,1);
  assert.equal(a.constraintDecisions[0].source,'brain');
  assert.equal(a.priorAttempts[0].id,payload.attemptId);
  assert.equal(require('../runtime/core/attempts.cjs').counts(a).total,2);
  assert.equal(p.turns,2);
  assert.equal(p.tasks.Other.resetCount,undefined);
  assert.equal(p.tasks.Later.resetCount,1);
  assert.equal(p.reviewStages.R1.state,'reset');
  assert.equal(p.reviewStages[response.roundId].acceptance,p.reviewStages.R1.acceptance);
  assert.equal(p.paused,false);
  assert.equal(recover(x,req).recoveryId,response.recoveryId);
  assert.throws(()=>x.desktop.submit(x.identities.worker,payload));
  assert.equal(x.p().tasks.A.state,'running');
  assert.equal(fs.readFileSync(path.join(x.workspace,'A.txt'),'utf8'),'original');
  assert.ok(fs.existsSync(path.join(x.store.root,'task-resets',response.recoveryId+'.json')));
});

const logPath='docs/logs/progress.md';
const original='| 时间 | 工作 |\n| --- | --- |\n\n## 历史记录\n旧内容\n';
const updated=original.replace('\n\n','\n| 20:08 | A 已通过初审 |\n\n');

function writeLog(x,content,file=logPath) {
  const dest=path.join(x.workspace,file);
  fs.mkdirSync(path.dirname(dest),{recursive:true});
  fs.writeFileSync(dest,content);
}
function approveRequest(view) {
  return requestFor(view,{logPath,eventId:view.events.find(e=>e.type==='review_decision' && e.taskId==='A').id,
    logEvidence:'逐行核对 A 的初审通过事件，原有表格和历史内容完整'});
}
async function logBetweenWorkers(x,options={}) {
  writeLog(x,original);
  x.task('A',options);x.task('B',{dependsOn:['A']});
  x.register();
  const worker=await x.claim('worker');
  fs.writeFileSync(path.join(x.workspace,'A.txt'),'first');
  await x.submit(worker);
  const reviewer=await x.claim('reviewer');
  x.d.pause('p',true);
  await x.submit(reviewer);
  writeLog(x,updated);
  writeLog(x,'brain plan','docs/plans/current.md');
  x.d.pause('p',false);
  await x.execute('B');
  const job=await x.claim('brain');
  assert.equal(job.kind,'stage_attention');
  return job;
}

test('one verified progress row between workers keeps both preliminary passes and the original full review',async t=>{
  const x=await setup(t);
  const job=await logBetweenWorkers(x);
  const view=inspect(x,job);
  assert.deepEqual(view.modes,['approve-log']);
  assert.deepEqual(view.logChange.lines,[{line:3,text:'| 20:08 | A 已通过初审 |'}]);
  assert.equal(view.logChange.registered,false);
  assert.ok(view.logChange.fromId && view.logChange.toId);
  const request=approveRequest(view);
  const alertEvent=x.store.state.events.find(e=>e.type==='stage_attention');
  assert.throws(()=>recover(x,{...request,eventId:alertEvent.id}),/matching/);
  assert.throws(()=>recover(x,{...request,logPath:'docs/logs/other.md'}),/matching/);
  assert.throws(()=>recover(x,{...request,eventId:'not-this-stage'}),/matching/);
  assert.throws(()=>recover(x,{...request,logEvidence:''}),/explain/);
  assert.equal(x.p().logApprovals,undefined);
  const r=recover(x,request);
  assert.equal(r.roundId,'R1');
  assert.equal(x.p().logApprovals[0].author,null);
  assert.equal(x.p().logApprovals[0].eventId,request.eventId);
  const final=await x.claim('brain');
  assert.equal(final.kind,'stage_review');
  assert.deepEqual(final.members.map(m=>m.taskId),['A','B']);
  for(const task of Object.values(x.p().tasks)) {
    assert.equal(task.attempts.length,2);
    assert.ok(task.stageHeld);
    assert.equal(task.preReview.verdict,'pass');
  }
  assert.throws(()=>x.final(final,{...x.verdict(final),members:[]}),/member/);
  x.final(final);
  assert.equal(x.p().reviewStages.R1.verdict,'pass');
  assert.equal(x.p().recoveryHistory.length,1);
});

test('an explicit user prohibition survives broad plan approval and only a documented exact exception applies',async t=>{
  const x=await setup(t);
  const rule={text:'禁止修改图标服务',source:'目标首条用户要求',prohibitedPaths:['IconThumbnailService.cpp']};
  const {job}=await workerBlock(x,{userConstraints:[rule]});
  const view=inspect(x,job);
  assert.deepEqual(view.userConstraints,[rule]);
  const req=edit=>requestFor(view,{mode:'rebuild',revisions:[edit]});
  for(const edit of [
    changeScope(), changeScope('user'), changeScope('brain',{approvedPaths:['IconThumbnailService.cpp']}),
    changeScope('brain',{allowedPaths:['iconthumbnailservice.cpp']}),changeScope('user',{acceptance:'new'})
  ]) {
    assert.throws(()=>recover(x,req(edit)),/user constraint|user decision|only instructions/);
    assert.deepEqual(x.p().tasks.A.userConstraints,[rule]);
    assert.equal(x.p().tasks.A.state,'blocked');
    assert.equal(x.p().tasks.A.resetCount,undefined);
  }
  require('../runtime/core/brain-attention.cjs').acknowledge(x.desktop,x.identities.brain,
    {taskId:'A',alertId:job.alertId,waitReason:'申请修改图标服务三行'});
  assert.equal(await x.claim('brain'),null);
  const accepted=inspect(x,job);
  const request=requestFor(accepted,{mode:'rebuild',revisions:[changeScope('user',{
    approvedPaths:['IconThumbnailService.cpp'],evidence:'用户明确授权本任务修改图标服务三行'})]});
  const response=recover(x,request);
  assert.equal(response.nextRole,'worker');
  assert.ok((await x.claim('worker')).prompt.includes('用户明确授权本任务修改图标服务三行'));
  assert.equal(x.p().tasks.A.resetCount,1);
  assert.deepEqual(x.p().tasks.A.userConstraints,[rule]);
  assert.equal(x.p().tasks.A.acceptance,'correct A');
  const newer={...rule,source:'用户稍后新增的限制'};
  assert.throws(()=>require('../runtime/core/constraints.cjs').checkScope(x.p(),x.p().tasks.A,
    ['IconThumbnailService.cpp'],[newer]),/Explicit user constraint/);
});

async function restart(x) {
  const {Store}=require('../runtime/core/storage.cjs');
  const {Dispatcher}=require('../runtime/core/dispatcher.cjs');
  const {Desktop}=require('../runtime/core/desktop.cjs');
  await x.d.stop();
  x.store.close();
  const store=new Store(x.store.root),d=new Dispatcher(store,{maxConcurrent:2}),desktop=new Desktop(d);
  d.recover();
  return {...x,store,d,desktop,p:()=>store.state.projects.p,close:async()=>{await d.stop();store.close();}};
}

test('an offline reviewer, operator pause and restarts on both sides of commit preserve one queued rebuild',async t=>{
  const x=await setup(t), {job}=await workerBlock(x);
  const req=requestFor(inspect(x,job),{mode:'rebuild',revisions:[changeScope()]});
  x.d.reviewerPresence.clear();
  const r=recover(x,req);
  assert.equal(r.state,'queued');
  assert.match(r.waitingFor,/审核员/);
  assert.equal(x.desktop.claim(x.identities.brain),null);
  assert.throws(()=>x.desktop.retry(x.identities.brain,{taskId:'A',reason:'other'}),/queued/);
  assert.equal(recover(x,req).duplicate,true);
  assert.equal(x.p().tasks.A.resetCount,undefined);
  x.d.pause('p',true);
  let y=await restart(x);
  try {
    y.desktop.assertBinding(y.identities.reviewer);
    y.d.tick();
    assert.equal(y.p().paused,true);
    assert.equal(y.p().recovery.id,r.recoveryId);
    assert.equal(y.p().tasks.A.attempts.length,1);
    y.d.pause('p',false);
    y.d.tick();
    await Promise.all([...y.d.active.values()].map(e=>e.promise));
    const next=y.desktop.claim(y.identities.worker);
    assert.equal(next.taskId,'A');
    const originalId=next.attemptId;
    y=await restart(y);
    y.desktop.assertBinding(y.identities.reviewer);
    assert.equal(recover(y,req).recoveryId,r.recoveryId);
    assert.equal(y.desktop.claim(y.identities.worker).attemptId,originalId);
    assert.equal(y.p().tasks.A.resetCount,1);
    assert.equal(y.p().recoveryHistory.length,1);
    assert.equal(y.store.state.events.filter(e=>e.type==='reset_task').length,1);
    assert.equal(Object.keys(y.p().reviewStages).length,2);
  } finally {await y.close();}
});

test('stale workspace, handover, pending receipts, active validation, budget and pause prevent a destructive reset',async t=>{
  const x=await setup(t);
  const {job}=await workerBlock(x);
  const view=inspect(x,job), req=requestFor(view,{mode:'rebuild',revisions:[changeScope()]});
  x.d.pause('p',true);
  assert.throws(()=>recover(x,req),/暂停/);
  x.d.pause('p',false);
  x.d.pendingSettlements.set('busy',{projectId:'p'});
  assert.throws(()=>recover(x,req),/回执/);
  x.d.pendingSettlements.clear();
  x.store.change(s=>{s.projects.p.handovers={worker:{previousClientId:'old'}};});
  assert.throws(()=>recover(x,req),/交接/);
  x.store.change(s=>{delete s.projects.p.handovers;s.projects.p.tasks.A.attempts.at(-1).validationPid=process.pid;});
  assert.throws(()=>recover(x,req),/Validation process/);
  x.store.change(s=>{delete s.projects.p.tasks.A.attempts.at(-1).validationPid;s.projects.p.tasks.A.maxAttempts=3;});
  assert.throws(()=>recover(x,req),/Stale/);
  assert.throws(()=>recover(x,{...req,previewId:inspect(x,job).previewId}),/budget/);
  fs.writeFileSync(path.join(x.workspace,'extra.txt'),'unattributed');
  assert.throws(()=>inspect(x,job),/unowned/);
  assert.equal(x.p().recovery,undefined);
  assert.equal(x.p().tasks.A.resetCount,undefined);
});

test('a changed workspace during an offline queue is checked again and preserves the old round and alert',async t=>{
  const x=await setup(t);
  const {job}=await workerBlock(x);
  const req=requestFor(inspect(x,job),{mode:'rebuild',revisions:[changeScope()]});
  x.d.reviewerPresence.clear();
  assert.equal(recover(x,req).state,'queued');
  fs.writeFileSync(path.join(x.workspace,'external.txt'),'unexpected');
  x.desktop.assertBinding(x.identities.reviewer);
  x.d.tick();
  assert.equal(x.p().recovery,undefined);
  assert.equal(x.p().recoveryHistory.at(-1).state,'failed');
  assert.equal(x.p().reviewStages.R1.state,'collecting');
  assert.equal(x.p().tasks.A.resetCount,undefined);
  assert.equal((await x.claim('brain')).alertId,job.alertId);
});

function logProof(view,type) {
  const event=view.events.find(e=>e.type===type);
  assert.ok(event);
  return requestFor(view,{logPath,eventId:event.id,logEvidence:'任务名称与该事件一致，核实日志仅新增进度行'});
}
async function preliminaryDrift(x) {
  writeLog(x,original);
  x.task('A',{taskLogPath:logPath});
  x.register(x.definition(['A']));
  const worker=await x.claim('worker');
  fs.writeFileSync(path.join(x.workspace,'A.txt'),'submitted');
  await x.submit(worker);
  const review=await x.claim('reviewer');
  writeLog(x,updated.replace('已通过初审','已提交执行回执'));
  await x.submit(review);
  const job=await x.claim('brain');
  assert.equal(job.kind,'task_attention');
  const view=inspect(x,job);
  assert.equal(view.reviewReceiptId,review.attemptId);
  assert.equal(view.logChange.registered,true);
  return {review,job,view};
}

test('log drift at preliminary settlement replays the exact durable receipt without charging a second review',async t=>{
  const x=await setup(t), {review,view}=await preliminaryDrift(x);
  const request=logProof(view,'worker_submitted');
  const result=recover(x,request);
  assert.equal(result.settledAttemptId,review.attemptId);
  const final=await x.claim('brain');
  assert.equal(final.kind,'stage_review');
  assert.equal(x.p().tasks.A.attempts.length,2);
  assert.equal(x.p().tasks.A.preReview.attemptId,review.attemptId);
  assert.equal(x.store.state.events.filter(e=>e.type==='review_decision').length,1);
  assert.equal(recover(x,request).duplicate,true);
  x.final(final);
  assert.equal(x.p().tasks.A.state,'accepted');
});

test('neither altered durable receipts nor changed review copies can be accepted as verified logs',async t=>{
  const x=await setup(t), {review,view}=await preliminaryDrift(x);
  const req=logProof(view,'worker_submitted');
  const file=x.d.receiptPath(review.attemptId), saved=fs.readFileSync(file);
  fs.writeFileSync(file,saved.toString().replace('checked','forged'));
  assert.throws(()=>recover(x,req),/input changed/);
  assert.equal(x.p().logApprovals,undefined);
  fs.writeFileSync(file,saved);
  fs.writeFileSync(path.join(review.cwd,'A.txt'),'changed');
  assert.throws(()=>recover(x,{...req,reason:'重新核对副本'}),/input changed/);
  assert.equal(x.p().tasks.A.state,'blocked');
  assert.equal(x.p().logApprovals,undefined);
});

test('approved stage review logs are scoped to their exact transition, with old text, mode and other files protected',async t=>{
  const x=await setup(t);
  writeLog(x,original);
  writeLog(x,original,'docs/logs/other.md');
  x.task('A',{taskLogPath:logPath,maxAttempts:3});
  x.register(x.definition(['A']));
  await x.execute('A');
  const final=await x.claim('brain');
  assert.equal(final.kind,'stage_review');
  writeLog(x,updated,'docs/logs/other.md');
  assert.throws(()=>inspect(x,final),/does not belong/);
  writeLog(x,original,'docs/logs/other.md');
  for (const text of [updated.replace('旧内容','被重写'), updated.replaceAll('\n','\r\n'), '\ufeff'+updated]) {
    writeLog(x,text);
    assert.throws(()=>inspect(x,final),/new entries|encoding/);
  }
  writeLog(x,updated);
  const view=inspect(x,final), req=approveRequest(view);
  assert.deepEqual(view.exhausted,['A']);
  assert.equal(view.settling,true);
  fs.writeFileSync(path.join(x.workspace,'A.txt'),'unexpected');
  assert.throws(()=>recover(x,req),/unowned/);
  fs.writeFileSync(path.join(x.workspace,'A.txt'),'A');
  writeLog(x,updated+'another row\n');
  assert.throws(()=>recover(x,req),/Stale/);
  writeLog(x,updated);
  assert.throws(()=>x.final(final),/unowned/);
  assert.equal(recover(x,req).attemptId,final.attemptId);
  assert.equal(x.p().tasks.A.state,'review_ready');
  const proof=x.p().logApprovals[0].eventId;
  x.store.change(s=>{s.projects.p.logApprovals[0].eventId='stale';});
  assert.throws(()=>x.final(final),/evidence mismatch/);
  x.store.change(s=>{s.projects.p.logApprovals[0].eventId=proof;});
  writeLog(x,updated+'unverified\n');
  assert.throws(()=>x.final(final),/unowned/);
  writeLog(x,updated);
  fs.writeFileSync(path.join(final.cwd,'extra.txt'),'disallowed');
  assert.throws(()=>x.final(final),/reviewer changed/);
  fs.unlinkSync(path.join(final.cwd,'extra.txt'));
  x.final(final);
  assert.equal(x.p().reviewStages.R1.verdict,'pass');
});

test('a whole-stage receipt recovered after a log insertion is settled once and does not cause a repeat review',async t=>{
  const x=await setup(t);
  writeLog(x,original);
  x.task('A');
  x.register(x.definition(['A']));
  await x.execute('A');
  const final=await x.claim('brain');
  const result=x.verdict(final);
  const {sha,atomic}=require('../runtime/core/storage.cjs');
  atomic(x.d.receiptPath(final.attemptId),{kind:'batch',roundId:final.roundId,result,hash:sha(JSON.stringify(result)),usage:null});
  writeLog(x,updated);
  const y=await restart(x);
  try {
    y.desktop.assertBinding(y.identities.reviewer);
    const job=y.desktop.claim(y.identities.brain);
    assert.equal(job.kind,'stage_attention');
    const view=inspect(y,job);
    assert.equal(view.durableReceipt,true);
    const req=approveRequest(view);
    const recovered=recover(y,req);
    assert.equal(recovered.settledAttemptId,final.attemptId);
    assert.equal(recover(y,req).duplicate,true);
    assert.equal(y.p().tasks.A.state,'accepted');
    assert.equal(y.store.state.events.filter(e=>e.type==='stage_review_settled').length,1);
    assert.equal(y.p().turns,3);
    assert.equal(y.desktop.claim(y.identities.brain).kind,'planning');
  } finally {await y.close();}
});

test('old retry defaults to a worker for a business block and preserves manual environment retry behavior',async t=>{
  const x=await setup(t);
  const original=await reviewBlock(x,'review');
  await x.claim('brain');
  const result=x.desktop.retry(x.identities.brain,{taskId:'A',reason:'repair the code'});
  assert.equal(result.nextRole,'worker');
  assert.equal(result.previousArtifactId,original.artifactId);
  assert.equal((await x.claim('worker')).attemptId,result.attemptId);
});

test('rebuild of a frozen repair round carries earlier findings and charges the shared stage attempt once',async t=>{
  const x=await setup(t);
  x.task('A',{maxAttempts:12});
  x.register(x.definition(['A']));
  await x.execute('A');
  const old=await x.claim('brain');
  x.final(old,x.verdict(old,false));
  x.task('Fix',{dependsOn:['A'],allowedPaths:['A.txt']});
  const repair=x.definition(['Fix'],'R2');
  repair.members[0].repairKeys=['stage:integration'];
  x.register(repair);
  const worker=await x.claim('worker');
  await submitResult(x,worker,{status:'blocked',summary:'need another source file'});
  const view=inspect(x,await x.claim('brain'));
  assert.deepEqual(view.reviewTaskIds,['A','Fix']);
  const response=recover(x,requestFor(view,{mode:'rebuild',revisions:[{
    taskId:'Fix',source:'brain',evidence:'scope set by planner',allowedPaths:['A.txt','Fix.txt']
  }]}));
  assert.notEqual(response.roundId,'R2');
  assert.equal(x.p().reviewStages.R1.state,'reset');
  assert.equal(x.p().reviewStages.R2.state,'reset');
  assert.equal(x.p().tasks.A.maxAttempts,12);
  assert.deepEqual(x.p().tasks.A.priorStageRefs,[old.attemptId]);
  assert.throws(()=>x.final(old,x.verdict(old,false)),/identity/);
  await x.execute('A','A.txt','new deliverable');
  await x.execute('Fix');
  const final=await x.claim('brain');
  const report=JSON.parse(fs.readFileSync(path.join(final.cwd,'.dispatch-evidence','stage.json')));
  assert.equal(report.history[0].issues[0].key,'stage:integration');
  assert.deepEqual(report.members.map(m=>m.taskId),['A','Fix']);
  assert.deepEqual(require('../runtime/core/attempts.cjs').counts(x.p().tasks.A),{execution:2,review:4,total:6});
  x.final(final);
  assert.equal(x.p().tasks.Fix.state,'accepted');
});

test('a storage interruption between reset and new stage publication never publishes a partial reset',async t=>{
  const x=await setup(t);
  const {job}=await workerBlock(x);
  const req=requestFor(inspect(x,job),{mode:'rebuild',revisions:[changeScope()]});
  const rename=fs.renameSync;
  let blocked=0;
  t.mock.method(fs,'renameSync',(from,to)=>{
    if (to===x.store.file && x.store.state.projects.p.recoveryHistory?.at(-1)?.state==='applied') {
      blocked++;
      throw Object.assign(Error('simulated interruption'),{code:'EACCES'});
    }
    return rename(from,to);
  });
  const result=recover(x,req);
  assert.equal(result.state,'queued');
  assert.equal(result.storage.exhausted,true);
  assert.equal(x.p().tasks.A.state,'blocked');
  assert.equal(x.p().reviewStages.R1.state,'collecting');
  x.d.tick();x.d.tick();
  assert.equal(blocked,1);
  assert.equal(x.store.state.events.filter(e=>e.type==='reset_task').length,0);
  t.mock.restoreAll();
  const y=await restart(x);
  try {
    y.desktop.assertBinding(y.identities.reviewer);
    y.d.tick();
    await Promise.all([...y.d.active.values()].map(e=>e.promise));
    assert.equal(y.p().tasks.A.resetCount,1);
    assert.equal(y.p().tasks.A.lastResetId,result.recoveryId);
    assert.equal(y.p().reviewStages.R1.state,'reset');
    assert.equal(y.p().recoveryHistory.length,1);
    assert.equal(y.store.state.events.filter(e=>e.type==='reset_task').length,1);
    assert.equal(y.desktop.claim(y.identities.worker).attemptId,recover(y,req).attemptId);
  } finally {await y.close();}
});

test('uncertain execution needs checked stop evidence, and a different activity still blocks dispatch',async t=>{
  const x=await setup(t);
  x.task('A');
  x.register(x.definition(['A']));
  const worker=await x.claim('worker');
  x.d.block('p','A',worker.attemptId,'uncertain','validation stopped without a receipt');
  const job=await x.claim('brain'),view=inspect(x,job);
  assert.equal(view.requiresStopEvidence,true);
  const req=requestFor(view);
  assert.throws(()=>recover(x,req),/Confirm old processes/);
  assert.throws(()=>recover(x,{...req,confirmedStopped:true}),/Stop evidence/);
  x.store.change(s=>{
    s.projects.p.brainActivities.other={kind:'other',source:'independent inspection',id:'other',
      clientId:x.identities.brain.clientId,role:'brain',startedAt:new Date().toISOString()};
  });
  const result=recover(x,{...req,confirmedStopped:true,stopEvidence:'核实旧会话已结束，验证进程已退出，未生成回执'});
  assert.match(result.waitingFor,/其他大脑活动/);
  assert.equal(result.attemptId,undefined);
  assert.equal(await x.claim('worker'),null);
  activities.end(x.desktop,x.identities.brain,{activityId:'other'});
  const next=await x.claim('worker');
  assert.notEqual(next.attemptId,worker.attemptId);
  assert.equal(x.desktop.status(x.identities.brain).recovery.attemptId,next.attemptId);
});

test('the authorized web goal remains active across recovery, a foreign goal and stale binding cannot target it',async t=>{
  const x=await setup(t);
  x.store.change(s=>{
    const p=s.projects.p;
    p.goals={current:{id:'current',state:'active',title:'Now',objective:'保持原有约束'},
      later:{id:'later',state:'queued',title:'Later',objective:'下一目标'}};
    p.goalQueue=['later'];p.activeGoalId='current';p.startup.goalId='current';
  });
  const {job}=await workerBlock(x);
  const view=inspect(x,job);
  assert.equal(view.goalId,'current');
  assert.equal(view.objective,'保持原有约束');
  const req=requestFor(view,{mode:'rebuild',revisions:[changeScope()]});
  for (const target of [{projectId:'elsewhere'},{goalId:'later'},{taskId:'B'},{roundId:'R0'},{contractHash:'stale'}])
    assert.throws(()=>recover(x,{...req,...target}),/target mismatch/);
  assert.throws(()=>x.desktop.recover({...x.identities.brain,clientId:'revoked'},req),/revoked/);
  const r=recover(x,req);
  assert.equal(x.p().activeGoalId,'current');
  assert.equal(x.p().reviewStages[r.roundId].goalId,'current');
  assert.deepEqual(x.p().goalQueue,['later']);
  assert.equal(x.p().goals.later.state,'queued');
  assert.equal((await x.claim('worker')).goalId,'current');
});

test('scope correction remains assigned to the original worker and cannot absorb unauthorized changes into a new baseline',async t=>{
  const x=await setup(t);
  x.task('A');x.register(x.definition(['A']));
  const worker=await x.claim('worker');
  fs.writeFileSync(path.join(x.workspace,'extra.txt'),'outside');
  await submitResult(x,worker,{status:'blocked'});
  const job=await x.claim('brain');
  assert.equal(job.kind,'scope_attention');
  const view=inspect(x,job);
  assert.deepEqual(view.modes,['retry-worker']);
  assert.throws(()=>recover(x,requestFor(view,{mode:'rebuild',revisions:[changeScope()]})),/not available/);
  const r=recover(x,requestFor(view));
  const next=await x.claim('worker');
  assert.equal(next.attemptId,r.attemptId);
  assert.match(next.prompt,/extra\.txt/);
  assert.equal(x.p().tasks.A.attempts.at(-1).scopeRecovery.clientId,x.identities.worker.clientId);
  assert.equal(x.p().tasks.A.scopeAlert.acknowledged,true);
  assert.equal(x.p().tasks.A.resetCount,undefined);
});

test('wake and claim select the same task before a simultaneous stage alert and resolve them separately',async t=>{
  const x=await setup(t);
  const {job}=await workerBlock(x);
  x.d.reviewerPresence.clear();
  x.d.tick();
  const stageAlert=x.p().reviewStages.R1.alertId;
  assert.ok(stageAlert);
  const {Wake}=require('../runtime/core/wake.cjs');
  const wake=new Wake(x.desktop,{});
  const notifications=[];
  wake.attentionNotice=async()=>notifications.push('task');
  wake.batchNotice=async()=>notifications.push('stage');
  await wake.run();
  assert.deepEqual(notifications,['task']);
  assert.equal((await x.claim('brain')).alertId,job.alertId);
  assert.throws(()=>inspect(x,{alertId:stageAlert}),/Claim/);
  x.desktop.assertBinding(x.identities.reviewer);
  const result=recover(x,requestFor(inspect(x,job)));
  assert.equal(result.attemptId,undefined);
  assert.equal(x.p().reviewStages.R1.alertId,stageAlert);
  await wake.run();
  assert.deepEqual(notifications,['task','stage']);
  const second=await x.claim('brain');
  assert.equal(second.alertId,stageAlert);
  const continued=recover(x,requestFor(inspect(x,second)));
  assert.equal(continued.recoveryMode,'resume-stage');
  assert.equal(continued.mode,'wait');
  assert.equal(x.desktop.status(x.identities.brain).recovery.mode,'resume-stage');
  const worker=await x.claim('worker');
  assert.equal(worker.attemptId,continued.attemptId);
  assert.equal(x.p().tasks.A.attempts.length,2);
  assert.ok(Object.values(x.p().brainActivities).every(a=>a.settledAt));
});

test('a reclaimed alert gets a fresh activity after activity-end, without losing the first usage window',async t=>{
  const x=await setup(t);
  const {job}=await workerBlock(x);
  const first=Object.values(x.p().brainActivities)[0];
  activities.end(x.desktop,x.identities.brain,{activityId:first.id});
  assert.throws(()=>inspect(x,job),/Claim/);
  const same=await x.claim('brain');
  assert.equal(same.alertId,job.alertId);
  assert.equal(Object.values(x.p().brainActivities).length,2);
  recover(x,requestFor(inspect(x,same)));
  assert.ok(Object.values(x.p().brainActivities).every(a=>a.settledAt));
  assert.equal((await x.claim('worker')).taskId,'A');
});

test('a verified new log before preliminary preparation uses the submitted artifact and still needs review',async t=>{
  const x=await setup(t);
  writeLog(x,original);
  x.task('A',{taskLogPath:logPath});
  x.register(x.definition(['A']));
  const worker=await x.claim('worker');
  x.d.pause('p',true);
  await x.submit(worker);
  const artifact=x.p().tasks.A.artifactId;
  writeLog(x,updated.replace('已通过初审','已提交'));
  x.d.pause('p',false);
  const job=await x.claim('brain');
  const view=inspect(x,job);
  assert.equal(view.recommendedMode,'approve-log');
  assert.equal(view.reviewReceiptId,undefined);
  const result=recover(x,logProof(view,'worker_submitted'));
  assert.equal(result.nextRole,'reviewer');
  assert.equal(x.p().tasks.A.stageHeld,undefined);
  const reviewer=await x.claim('reviewer');
  assert.equal(reviewer.artifactId,artifact);
  await x.submit(reviewer);
  const final=await x.claim('brain');
  assert.equal(final.kind,'stage_review');
  x.final(final);
  assert.equal(x.p().tasks.A.state,'accepted');
});

test('exhausted task budget cannot turn resume-stage into a repeated identical alert',async t=>{
  const x=await setup(t);
  const job=await stageBlock(x);
  x.store.change(s=>{s.projects.p.tasks.A.maxAttempts=2;});
  const view=inspect(x,job);
  assert.deepEqual(view.exhausted,['A']);
  assert.throws(()=>recover(x,requestFor(view)),/budget exhausted/);
  assert.equal(x.p().reviewStages.R1.alertId,job.alertId);
  assert.equal(x.p().recovery,undefined);
  x.desktop.taskBudget(x.identities.brain,{taskId:'A',additionalAttempts:1,reason:'终审额度'});
  const current=inspect(x,job);
  assert.deepEqual(current.exhausted,[]);
  recover(x,requestFor(current));
  assert.equal((await x.claim('brain')).kind,'stage_review');
});

test('later log approvals retain every previously verified row and cannot revert to an earlier approved version',async t=>{
  const x=await setup(t);
  writeLog(x,original);
  x.task('A',{taskLogPath:logPath});
  x.register(x.definition(['A']));
  await x.execute('A');
  const final=await x.claim('brain');
  writeLog(x,updated);
  const first=approveRequest(inspect(x,final));
  recover(x,first);
  writeLog(x,original);
  assert.throws(()=>x.final(final),/unowned/);
  assert.throws(()=>inspect(x,final),/new entries/);
  writeLog(x,updated.replace('已通过初审','改写先前的进度'));
  assert.throws(()=>inspect(x,final),/new entries/);
  const secondText=updated.replace('\n\n','\n| 20:09 | 开始终审 |\n\n');
  writeLog(x,secondText);
  const second=inspect(x,final);
  assert.deepEqual(second.logChange.lines,[{line:4,text:'| 20:09 | 开始终审 |'}]);
  assert.notEqual(second.previewId,first.previewId);
  recover(x,logProof(second,'stage_review_prepared'));
  assert.equal(x.p().logApprovals.length,2);
  assert.equal(x.p().logApprovals[1].previousAfter,x.p().logApprovals[0].after);
  writeLog(x,updated);
  assert.throws(()=>x.final(final),/unowned/);
  writeLog(x,secondText);
  x.final(final);
  assert.equal(x.p().tasks.A.state,'accepted');
});

test('a log verified before the stage copy and another after it use their own snapshot baselines',async t=>{
  const x=await setup(t), {view}=await preliminaryDrift(x);
  recover(x,logProof(view,'worker_submitted'));
  const final=await x.claim('brain');
  const first=fs.readFileSync(path.join(x.workspace,logPath),'utf8');
  writeLog(x,first+'进入终审\n');
  const second=inspect(x,final);
  assert.deepEqual(second.logChange.lines.map(row=>row.text),['进入终审']);
  recover(x,logProof(second,'stage_review_prepared'));
  x.final(final);
  assert.equal(x.p().tasks.A.state,'accepted');
  assert.equal(x.p().tasks.A.attempts.length,2);
});

test('a durable preliminary review can settle while the unrelated offline stage alert remains blocked',async t=>{
  const x=await setup(t);
  const {job,review}=await preliminaryDrift(x);
  x.d.reviewerPresence.clear();
  x.d.tick();
  const stageAlert=x.p().reviewStages.R1.alertId;
  assert.ok(stageAlert);
  const result=recover(x,logProof(inspect(x,job),'worker_submitted'));
  assert.equal(result.settledAttemptId,review.attemptId);
  assert.equal(x.p().tasks.A.stageHeld,true);
  assert.equal(x.p().reviewStages.R1.state,'blocked');
  const stageJob=await x.claim('brain');
  assert.equal(stageJob.alertId,stageAlert);
  x.desktop.assertBinding(x.identities.reviewer);
  recover(x,requestFor(inspect(x,stageJob)));
  const final=await x.claim('brain');
  assert.equal(final.kind,'stage_review');
  x.final(final);
  assert.equal(x.p().tasks.A.attempts.length,2);
});
