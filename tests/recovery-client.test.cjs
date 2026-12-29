'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const execFile=require('node:util').promisify(require('node:child_process').execFile);
const {initialize}=require('../runtime/wizard.cjs');
const {call}=require('../runtime/desktop-client.cjs');
const {serve,registerDesktop,bindWake,fakeWake}=require('./service-fixture.cjs');
const {startHttp,beginHttp,approveHttp}=require('./stage-fixture.cjs');

for (const mode of ['wake','wait']) test('brain CLI recovers through authenticated '+mode+' without console access',async()=>{
  const parent=path.resolve('tmp');
  fs.mkdirSync(parent,{recursive:true});
  const temp=fs.mkdtempSync(path.join(parent,'recovery-client-'));
  const workspace=path.join(temp,'project'),data=path.join(temp,'service');
  const credential=path.join(temp,'brain.json');
  fs.mkdirSync(workspace);
  initialize(data);
  const service=await serve(data,{wakeAdapter:fakeWake(workspace)});
  const run=async(...args)=>JSON.parse((await execFile(process.execPath,
    [path.resolve('runtime/desktop-client.cjs'),...args,'--credential',credential,'--data',data],
    {cwd:workspace,windowsHide:true,timeout:30000})).stdout);
  try {
    const attach=role=>registerDesktop(data,{workspace,role,sessionId:role+'-fixture',clientId:crypto.randomUUID(),
      token:crypto.randomBytes(32).toString('hex')});
    const brain=await attach('brain'),worker=await attach('worker'),reviewer=await attach('reviewer');
    fs.writeFileSync(credential,JSON.stringify({...brain,data}));
    if (mode==='wake') await bindWake(data,brain,{provider:'codex',threadId:'brain-fixture',turnId:'fixture-turn'});
    await startHttp(data,brain,reviewer);
    await call(data,brain,{action:'plan',task:{id:'T',title:'task',instructions:'edit',acceptance:'works',
      allowedPaths:['README.md'],maxAttempts:10}});
    await beginHttp(data,brain,['T']);
    const take=async()=> (await call(data,worker,{action:'wait'})).job;
    const submit=(j,status)=>call(data,worker,{action:'submit',taskId:j.taskId,attemptId:j.attemptId,
      result:{projectId:j.projectId,taskId:j.taskId,attemptId:j.attemptId,role:'worker',status,
        summary:'检查授权范围',checks:[],unverified:[]}});
    const old=await take();
    fs.writeFileSync(path.join(workspace,'README.md'),'first');
    const blocked=await submit(old,'blocked');
    assert.equal(blocked.nextAction,'wait');
    assert.match(blocked.nextInstruction,/大脑处理/);
    const {job}=mode==='wake'?await run('claim'):await run('wait','--seconds','8');
    assert.equal(job.kind,'task_attention');
    assert.match(job.prompt,/recovery-preview/);
    for(const peer of [worker,reviewer]) {
      await assert.rejects(call(data,peer,{action:'recovery-preview',alertId:job.alertId}),/Only brain/);
      await assert.rejects(call(data,peer,{action:'recover',alertId:job.alertId}),/Only brain/);
    }
    const preview=await run('recovery-preview','--alert-id',job.alertId);
    const common={alertId:job.alertId,previewId:preview.previewId,reason:'核对本阶段原始目标'};
    const file=path.join(temp,'request.json');
    fs.writeFileSync(file,JSON.stringify({...common,mode:'rebuild',revisions:[{taskId:'T',source:'brain',
      allowedPaths:['README.md','details.md'],evidence:'原任务范围由大脑拟定'}]}));
    const args=mode==='wake'?['recover','--file',file]:['recover','--alert-id',common.alertId,
      '--preview-id',common.previewId,'--mode','retry-worker','--reason',common.reason];
    const recovered=await run(...args);
    assert.equal(recovered.state,'applied');
    assert.equal(recovered.recoveryMode,mode==='wake'?'rebuild':'retry-worker');
    assert.equal(recovered.nextRole,'worker');
    if(mode==='wake')assert.equal(recovered.parked,true);
    else assert.equal(recovered.nextAction,'wait');
    const status=await run('status');
    assert.equal(status.paused,false);
    assert.equal(status.recovery.recoveryId,recovered.recoveryId);
    assert.equal(status.tasks[0].attemptCounts.total,2);
    assert.equal(status.tasks[0].maxAttempts,10);
    assert.equal((await run(...args)).duplicate,true);
    const next=await take();
    assert.notEqual(next.attemptId,old.attemptId);
    assert.equal(next.attemptId,recovered.attemptId);
    if(mode==='wake')assert.match(next.prompt,/details\.md/);
    fs.writeFileSync(path.join(workspace,'README.md'),'corrected');
    await submit(next,'submitted');
    await approveHttp(data,brain,reviewer);
    assert.equal((await run('status')).tasks[0].state,'accepted');
  } finally {
    await service.close();
    fs.rmSync(temp,{recursive:true,force:true});
  }
});
