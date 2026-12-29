'use strict';
// Run from the repository root. Everything including the test user's index lives under tmp.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const {spawnSync, execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {setTimeout: delay} = require('node:timers/promises');
const now = () => performance.now();
const ms = start => +(now() - start).toFixed(2);
const log = (scenario, data) => console.log(JSON.stringify({scenario, ...data}));
const temp = path.resolve('tmp');
if (require.main !== module) {
  // Loaded only with -r for the isolated test clients. Emit counters and
  // timings, never headers, paths, raw requests, stdout or credential values.
  assert.ok(process.env.TD_BENCH_ROOT && process.env.TD_BENCH_TRACE === '1');
  const fetch = global.fetch, requests=[],writes=[];
  global.fetch=async(url,opts)=>{
    const name = new URL(url).pathname === '/ready' ? 'ready' : JSON.parse(opts.body || '{}').action || 'other';
    const start=now();
    try { return await fetch(url,opts); }
    finally {
      const startMs=+(performance.timeOrigin+start-Number(process.env.TD_CLIENT_STARTED)).toFixed(2);
      requests.push({name,startMs,ms:ms(start)});
    }
  };
  const storage=require('../runtime/core/storage.cjs'),write=storage.atomicChanged;
  storage.atomicChanged=(file,value)=>{
    const start=now(),changed=write(file,value);
    writes.push({kind:path.basename(path.dirname(file))==='connections'?'descriptor':'credential',changed,ms:ms(start)});
    return changed;
  };
  process.once('exit',()=>fs.writeSync(2,'TD_TRACE '+JSON.stringify({requests,writes})+'\n'));
} else if (!process.env.TD_BENCH_ROOT) {
  fs.mkdirSync(temp, {recursive:true});
  const home = fs.mkdtempSync(path.join(temp, 'dispatch-benchmark-'));
  try {
    const child = spawnSync(process.execPath, [__filename, ...process.argv.slice(2)], {
      stdio:'inherit', windowsHide:true, env:{...process.env, HOME:home, USERPROFILE:home, TEMP:home, TMP:home, TMPDIR:home,
        APPDATA:path.join(home,'roaming'), LOCALAPPDATA:path.join(home,'local'), XDG_CONFIG_HOME:path.join(home,'config'),
        XDG_CACHE_HOME:path.join(home,'cache'), NO_PROXY:'127.0.0.1,localhost',
        TD_BENCH_ROOT:home, CODEX_HOME:path.join(home,'.codex'), npm_config_cache:path.join(home,'npm'), npm_config_offline:'true'}
    });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally { fs.rmSync(home, {recursive:true, force:true, maxRetries:10}); }
} else {
  main(process.env.TD_BENCH_ROOT).catch(e=>{console.error(e);process.exitCode=1;});
}

async function main(home) {
  assert.equal(path.dirname(home),temp);
  assert.equal(require('node:os').homedir(),home);
  const scenarios = {catalog, drafts, draftStage, codex, history, single:root=>stage(root,false,1), stage,
    validation:root=>stage(root,true), cold:root=>waitClient(root,true), long:longClient, wait:waitClient, connect};
  const names = process.argv.slice(2);
  if (names.includes('browser')) scenarios.browser=root=>require('./browser-benchmark.cjs')(root,sampleTasks,traceClient);
  for (const name of names.length ? names : Object.keys(scenarios)) {
    assert.ok(Object.hasOwn(scenarios,name),'Unknown benchmark');
    const root = fs.mkdtempSync(path.join(home,name+'-'));
    await scenarios[name](root);
  }
}

function sampleTasks(count) {
  return Object.fromEntries(Array.from({length:count},(_,i)=>{
    const id='item'+i;
    return [id,{id,title:'项目验收 '+i, instructions:'实现并执行独立检查', acceptance:'完成', allowedPaths:[id+'.txt'],
      contractRevision:1, attempts:[], maxAttempts:12, state:i%4?'accepted':'ready', plannedWorkerId:'default',
      currentWorkerId:'default',plannedRequiredCapability:null,dependsOn:i?['item'+(i-1)]:[]}];
  }));
}

function catalog(root) {
  const registry = require('../runtime/core/service-registry.cjs');
  const {projectView} = require('../runtime/catalog-console.cjs');
  const options = {file:path.join(root,'registry.json')};
  for (let i=0;i<20;i++) {
    const data=path.join(root,'data'+i), workspace=path.join(root,'work'+i);
    fs.mkdirSync(data); fs.mkdirSync(workspace);
    const p={workspace,mode:'desktop',id:'p'+i,maxTurns:null,turns:0,projectBudgetEnabled:false,tasks:sampleTasks(50)};
    require('../runtime/core/storage.cjs').atomic(path.join(data,'state.json'),{version:2,revision:1,projects:{[p.id]:p},events:[]});
    registry.register(data,[workspace],options);
  }
  const read=registry.stateAt;
  let reads=0;
  registry.stateAt=(...args)=>{reads++;return read(...args);};
  try {
    projectView(options);
    const times=[];
    for(let i=0;i<10;i++){
      reads=0;
      const start=now(), cards=projectView(options);
      times.push(ms(start));
      assert.equal(cards.length,20);
      assert.ok(cards.every(c=>c.taskCount===50 && c.activeTaskCount===13));
    }
    log('catalog',{reads,times});
  } finally { registry.stateAt=read; }
}

async function fixture(fn) {
  const cleanup=[];
  try {
    const x=await require('../tests/stage-fixture.cjs').setup({after:cb=>cleanup.push(cb)});
    await fn(x);
  } finally { for (const cb of cleanup.reverse()) await cb(); }
}

async function stage(root,validate=false,count=3) {
  await fixture(async x=>{
    const ids=['A','B','C'].slice(0,count);
    for(let i=0;i<32;i++)fs.writeFileSync(path.join(x.workspace,'source'+i+'.txt'),'示例'.repeat(64));
    if(validate) {
      fs.mkdirSync(path.join(x.workspace,'node_modules'));
      const scripts={build:'node check.cjs',test:'node check.cjs',lint:'node check.cjs'};
      fs.writeFileSync(path.join(x.workspace,'package.json'),JSON.stringify({scripts}));
      fs.writeFileSync(path.join(x.workspace,'package-lock.json'),'{}');
      fs.writeFileSync(path.join(x.workspace,'check.cjs'),"require('node:assert/strict').ok(require('node:fs').existsSync('A.txt'));");
      x.d.configureValidation('p',{dependencies:'copy-node-modules',checks:Object.keys(scripts).map(k=>['run',k])},'verify');
    }
    for(const id of ids)x.task(id,validate?{validationProfile:'verify'}:{});
    const m=require('../runtime/core/maintenance.cjs'), size=m.size, original=x.d.checkStorage;
    let rounds=0,extraTrees=0,storageMs=0;
    m.size=(file,...args)=>{if(path.basename(file)==='tree')extraTrees++;return size(file,...args);};
    x.d.checkStorage=function(...args){ rounds++;const t=now();try{return original.apply(this,args);}finally{storageMs+=now()-t;} };
    try {
      const t=now();
      x.register(x.definition(ids));
      for (const id of ids) await x.execute(id);
      x.final(await x.claim('brain'));
      const elapsed=ms(t);
      const reports=validate?fs.readdirSync(path.join(x.store.root,'validations'),{recursive:true}).filter(f=>path.basename(f)==='report.json'):[];
      const checks=reports.map(f=>JSON.parse(fs.readFileSync(path.join(x.store.root,'validations',f))));
      assert.equal(reports.length,validate?6:0);
      assert.ok(checks.every(c=>c.passed&&c.checks.length===3));
      if (count===3) assert.equal(rounds,validate?18:12);
      log(validate?'validation':count===1?'single':'stage',{rounds,extraTrees,storageMs:+storageMs.toFixed(2),elapsed,reports:reports.length,commands:checks.length*3});
    } finally {m.size=size;}
  });
}

async function history() {
  await fixture(async x=>{
    x.store.change(s=>{s.projects.p.tasks=sampleTasks(500);});
    for(const compact of [false,true]){
      let bytes;
      const times=[];
      for(let i=0;i<10;i++){
        const t=now();
        const result=x.desktop.status(x.identities.brain,{compact});
        bytes=Buffer.byteLength(JSON.stringify(result));
        times.push(ms(t));
      }
      log('history',{compact,bytes,times});
    }
  });
}

function fiveDrafts(){
  return Object.values(sampleTasks(5)).map(({id,title,instructions,acceptance,allowedPaths,dependsOn})=>({id,title,instructions,acceptance,allowedPaths,dependsOn}));
}

async function drafts() {
  await fixture(async x=>{
    const tasks=fiveDrafts();
    const start=now(),revision=x.store.state.revision;
    if(x.desktop.planMany)x.desktop.planMany(x.identities.brain,tasks);
    else for(const task of tasks)x.desktop.plan(x.identities.brain,task);
    log('drafts',{commits:x.store.state.revision-revision,elapsed:ms(start)});
    assert.equal(Object.keys(x.p().tasks).length,5);
  });
}

// Include one Node CLI process per request and the explicit stage confirmation.
// Hold the project paused so the first execution cannot skew either sample.
async function draftStage(root) {
  const data=path.join(root,'data'),workspace=path.join(root,'work'),credential=path.join(root,'brain.json');
  fs.mkdirSync(workspace);
  require('../runtime/wizard.cjs').initialize(data);
  const fixture=require('../tests/service-fixture.cjs');
  const service=await fixture.serve(data,{wakeAdapter:fixture.fakeWake(workspace)});
  try{
    const attach=role=>fixture.registerDesktop(data,{workspace,role,clientId:crypto.randomUUID(),token:crypto.randomBytes(32).toString('hex')});
    const brain=await attach('brain');
    await attach('worker');
    await require('../tests/stage-fixture.cjs').startHttp(data,brain);
    service.dispatcher.pause(brain.projectId,true);
    fs.writeFileSync(credential,JSON.stringify({...brain,data,workspace}),{mode:0o600});
    const tasks=fiveDrafts(),many=!!service.admin.desktop.planMany;
    const store=service.store,project=()=>store.state.projects[brain.projectId];
    const write=(name,value)=>{
      const file=path.join(root,name+'.json');
      fs.writeFileSync(file,JSON.stringify(value));
      return file;
    };
    const requests=many?[['plan-many',write('drafts',{tasks})]]:tasks.map(task=>['plan',write(task.id,task)]);
    const stageFile=write('stage',{roundId:'one',stageId:'all',milestone:'登记',acceptance:'逐项核实',members:tasks.map(task=>({taskId:task.id}))});
    const cli=path.resolve('runtime/desktop-client.cjs');
    async function invoke(action,file) {
      const {stdout}=await promisify(execFile)(process.execPath,[cli,action,'--file',file,'--credential',credential,'--data',data],{cwd:workspace,windowsHide:true});
      assert.equal(JSON.parse(stdout).ok,true);
    }
    let count=0;
    service.server.on('request',req=>{if(req.url==='/desktop')count++;});
    const started=now(),revision=store.state.revision;
    for(const request of requests)await invoke(...request);
    const draftMs=ms(started),draftCommits=store.state.revision-revision;
    const events=store.state.events.filter(e=>e.type==='task_created').length;
    assert.equal(events,5);
    assert.equal(draftCommits,requests.length);
    assert.ok(Object.values(project().tasks).every(t=>!t.roundId && !t.attempts.length));
    await invoke('stage-register',stageFile);
    const elapsed=ms(started);
    assert.equal(project().reviewStages.one.members.length,5);
    assert.equal(count,requests.length+1);
    assert.ok(Object.values(project().tasks).every(t=>!t.attempts.length));
    log('draftStage',{requests:count,draftCommits,events,draftMs,elapsed});
  }finally{await service.close();}
}

async function codex(root) {
  const {CodexWake}=require('../packages/session-wake/adapters/codex-wake.cjs');
  const adapter=new CodexWake(),id=crypto.randomUUID();
  for(let i=0;i<100;i++)fs.mkdirSync(path.join(root,'dir'+i));
  const filename=path.join(root,'dir99','rollout-2026-09-01T10-00-00-'+id+'.jsonl');
  const row=JSON.stringify({type:'event_msg',payload:{text:'a'.repeat(1024)}})+'\n';
  fs.writeFileSync(filename,JSON.stringify({type:'session_meta',payload:{id,cwd:root}})+'\n'+row.repeat(10000)+JSON.stringify({type:'turn_context',payload:{turn_id:'current'}})+'\n');
  const times=[];
  for(let i=0;i<7;i++){
    const start=now();assert.equal(await adapter.resolveTurn(id,root,root),'current');times.push(ms(start));
  }
  // Count separately so instrumentation is excluded from the timing samples.
  async function count(supplied) {
    let directories=0,parsed=0,bytes=0;
    const readDir=fs.readdirSync, stream=fs.createReadStream, parse=JSON.parse;
    fs.readdirSync=(...args)=>{directories++;return readDir(...args);};
    fs.createReadStream=(...args)=>{
      const input=stream(...args);
      input.on('data',chunk=>{bytes+=Buffer.byteLength(chunk);});
      return input;
    };
    JSON.parse=(...args)=>{parsed++;return parse(...args);};
    try {
      const binding=await require('../packages/session-wake/core/binding.cjs').prepareBinding({
        resolveTurn:(thread,workspace)=>adapter.resolveTurn(thread,workspace,root),
        verify:async b=>({thread:{id:b.threadId,cwd:root,status:{type:'idle'}}})
      },{provider:'codex',workspace:root,sessionId:id,...(supplied?{turnId:'current'}:{})});
      assert.equal(binding.turnId,'current');
      return {directories,parsed,bytes};
    } finally {fs.readdirSync=readDir;fs.createReadStream=stream;JSON.parse=parse;}
  }
  log('codex',{bytes:fs.statSync(filename).size,times,automatic:await count(false),supplied:await count(true)});
}

async function connect(root) {
  const workspace=path.join(root,'项目 workspace'), data=path.join(root,'service');
  fs.mkdirSync(workspace);
  require('../runtime/wizard.cjs').initialize(data);
  let verifies=0,verifyMs=0,reads=0;
  const sends=[],acks=[];
  const adapter={resolveTurn:async()=>'fixture-turn',read:async b=>{
      reads++;return {thread:{id:b.threadId,cwd:workspace,status:{type:'idle'}},turns:[]};
    },
    verify:async b=>{verifies++;const t=now();await delay(10);verifyMs=ms(t);return adapter.read(b);},
    send:async()=>{sends.push(now());await delay(15);acks.push(now());return {};}};
  const started=now();
  const service=await require('../runtime/server.cjs').serve(data,{wakeAdapter:{forProvider:()=>adapter}});
  const startupMs=ms(started);
  try {
    const setup=require('../runtime/core/project-setup.cjs');
    const {projectId,goalId}=setup.create(service.dispatcher,{workspace,commandId:crypto.randomUUID(),title:'首连',objective:'三端依次就绪'});
    const cli=path.resolve('runtime/desktop-client.cjs');
    const transaction=service.store.transaction;
    let commitMs;
    service.store.transaction=function(fn) {
      if (this.batching) return transaction.call(this,fn);
      const before=this.state.revision,start=now();
      const result=transaction.call(this,fn);
      if (this.state.revision!==before)commitMs=ms(start);
      return result;
    };
    for(const role of ['reviewer','worker','brain']){
      const provider=role==='reviewer'?'codex':'antigravity';
      const join=setup.joinId(service.store.state.projects[projectId],role);
      const args=[cli,'connect','--role',role,'--provider',provider,'--workspace',workspace,'--data',data,'--join-invitation',join];
      const env={...process.env,[provider==='codex'?'CODEX_THREAD_ID':'ANTIGRAVITY_CONVERSATION_ID']:crypto.randomUUID()};
      const project=service.store.state.projects[projectId];
      const invitation=setup.invitation(service.admin.desktop,project,data,role);
      const text=invitation.platforms.find(item=>item.provider===provider).text;
      if(text.includes('--compact'))args.push('--compact');
      if(role==='worker')args.push('--capability','general');
      const revision=service.store.state.revision,checks=verifies;
      const first=await traceClient(args,workspace,env);
      assert.equal(first.receipt.parked,true);
      assert.equal(verifies-checks,1);
      const commits=service.store.state.revision-revision;
      assert.equal(commits,1);
      const firstCommitMs=commitMs;
      assert.ok(Number.isFinite(firstCommitMs));
      const again=await traceClient(args,workspace,env);
      assert.equal(again.receipt.parked,true);
      assert.ok(!again.trace.writes.some(w=>w.changed));
      log('connect',{role,elapsed:first.ms,repeatMs:again.ms,bytes:first.bytes,inviteBytes:Buffer.byteLength(text),
        verifyMs,commits,commitMs:firstCommitMs,trace:first.trace,repeatWrites:again.trace.writes.filter(w=>w.changed).length});
    }
    service.store.transaction=transaction;
    assert.equal(verifies,3);
    assert.equal(sends.length,0);
    // Let the regular idle scan finish. Do not tick, claim or poll the dispatcher.
    await delay(1100);
    const idleProbes=reads-verifies;
    let planningReady,workerReady;
    const capture=service.store.onCommit;
    service.store.onCommit=(state,previous)=>{
      if(state.projects[projectId]?.planning && !planningReady)planningReady=now();
      if(state.projects[projectId]?.tasks?.sample?.attempts.at(-1)?.delivery && !workerReady)workerReady=now();
      capture(state,previous);
    };
    require('../runtime/core/goals.cjs').authorize(service.dispatcher,projectId,goalId,true);
    const ready=now();
    while(service.store.state.projects[projectId]?.planning?.wakeNotice?.status!=='sent' && now()-ready<10000)await delay(10);
    assert.equal(sends.length,1);
    assert.ok(planningReady);

    const desktop=service.admin.desktop;
    const brain={projectId,role:'brain',clientId:service.store.state.projects[projectId].bindings.brain.clientId};
    const job=desktop.claim(brain);
    assert.equal(job.kind,'planning');
    const gap=(end,start)=>+(end-start).toFixed(2);
    log('wake',{startupMs,verifies,idleProbes,sends:sends.length,afterAuthorizationMs:gap(sends[0],ready),
      afterReadyMs:gap(sends[0],planningReady),ackMs:gap(acks[0],sends[0]),claimMs:ms(acks[0])});
    desktop.plan(brain,{id:'sample',title:'派发样本',instructions:'模拟执行',acceptance:'确认身份',allowedPaths:['sample.txt'],
      workerId:'default',requiredCapability:'general'});
    let admitted;
    const execute=service.dispatcher.execute;
    service.dispatcher.execute=function(...args){
      admitted=now();
      return execute.apply(this,args);
    };
    const requested=now();
    require('../runtime/core/stage-review.cjs').register(desktop,brain,{stageId:'one',roundId:'r1',milestone:'模拟',
      acceptance:'身份正确',members:[{taskId:'sample'}]});
    const until=now()+10000;
    while(service.store.state.projects[projectId].tasks.sample.attempts.at(-1)?.wakeNotice?.status!=='sent' && now()<until)await delay(10);
    assert.equal(sends.length,2);
    assert.ok(admitted>=requested && workerReady>=admitted && acks[1]);
    const worker={projectId,role:'worker',workerId:'default',clientId:service.store.state.projects[projectId].bindings.worker.clientId};
    const attempt=desktop.claim(worker);
    const claimed=now();
    assert.equal(attempt.taskId,'sample');
    service.dispatcher.pause(projectId,true);
    const settling=now();
    desktop.submit(worker,{taskId:'sample',attemptId:attempt.attemptId,result:{projectId,role:'worker',taskId:'sample',
      attemptId:attempt.attemptId,status:'blocked',summary:'模拟结束',checks:[],unverified:['无真实模型']}});
    log('worker',{requestToExecutionMs:gap(admitted,requested),prepareMs:gap(workerReady,admitted),afterReadyMs:gap(sends[1],workerReady),ackMs:gap(acks[1],sends[1]),claimMs:gap(claimed,acks[1]),settleMs:ms(settling)});
  } finally {await service.close();}
}


async function traceClient(args,workspace,env,cold=false) {
  const start=now();
  const {stdout,stderr}=await promisify(execFile)(process.execPath,['-r',__filename,...args],
    {cwd:workspace,windowsHide:true,env:{...env,TD_BENCH_TRACE:'1',TD_CLIENT_STARTED:String(performance.timeOrigin+start)}});
  const elapsed=ms(start);
  const trace=JSON.parse(stderr.split('\n').find(line=>line.startsWith('TD_TRACE ')).slice(9));
  const names=trace.requests.map(r=>r.name);
  assert.deepEqual(names.slice(-2),['ready','connect']);
  assert.ok(names.length===2 || (cold && names.slice(0,-2).every(name=>name==='ready')));
  return {ms:elapsed,trace,receipt:JSON.parse(stdout),bytes:Buffer.byteLength(stdout)};
}

async function waitClient(root,cold=false) {
  const workspace=path.join(root,'非 Web'),data=path.join(root,'data');
  fs.mkdirSync(workspace);
  let service;
  if (!cold) {
    require('../runtime/wizard.cjs').initialize(data);
    service=await require('../runtime/server.cjs').serve(data,{wakeAdapter:{forProvider(){throw Error('wait-only');}}});
  }
  try {
    const args=[path.resolve('runtime/desktop-client.cjs'),'connect','--role','worker','--provider','zcode',
      '--workspace',workspace,'--data',data,'--invitation-id',crypto.randomUUID()];
    const result=await traceClient(args,workspace,process.env,cold);
    assert.equal(result.receipt.nextAction,'wait');
    assert.ok(result.receipt.nextCommand);
    log(cold?'cold':'wait',{elapsed:result.ms,trace:result.trace});
  } finally {
    if(service)await service.close();
    else if(fs.existsSync(path.join(data,'endpoint.json'))) {
      const endpoint=JSON.parse(fs.readFileSync(path.join(data,'endpoint.json'),'utf8'));
      await require('../runtime/wizard.cjs').request(data,{action:'stop'});
      const alive=require('../runtime/core/storage.cjs').alive;
      const end=now()+10000;
      while(alive(endpoint.pid) && now()<end)await delay(50);
      assert.equal(alive(endpoint.pid),false);
    }
  }
}

async function longClient(root) {
  const workspace=path.join(root,'长历史'),data=path.join(root,'data');
  fs.mkdirSync(workspace);
  require('../runtime/wizard.cjs').initialize(data);
  const adapter={verify:async b=>({thread:{id:b.threadId,cwd:workspace,status:{type:'idle'}},turns:[]})};
  const service=await require('../runtime/server.cjs').serve(data,{wakeAdapter:{forProvider:()=>adapter}});
  try {
    const setup=require('../runtime/core/project-setup.cjs');
    const {projectId}=setup.create(service.dispatcher,{workspace,commandId:crypto.randomUUID(),title:'长历史',objective:'接入检查'});
    service.store.change(s=>{
      const tasks=sampleTasks(500);
      for (const task of Object.values(tasks)) {
        task.state='accepted';
        for (const role of ['worker','reviewer']) {
          const id=task.id+'-'+role;
          task.attempts.push({id,role,settled:true,claimedAt:'2026-01-01T00:00:00Z',contractRevision:1});
          service.store.event(s,'attempt_prepared',{projectId,taskId:task.id,attemptId:id,role});
        }
      }
      s.projects[projectId].tasks=tasks;
    });
    const project=service.store.state.projects[projectId];
    const text=setup.invitation(service.admin.desktop,project,data,'brain').platforms.find(p=>p.provider==='antigravity').text;
    const args=[path.resolve('runtime/desktop-client.cjs'),'connect','--provider','antigravity','--role','brain',
      '--workspace',workspace,'--data',data,'--join-invitation',setup.joinId(project,'brain')];
    if(text.includes('--compact'))args.push('--compact');
    const result=await traceClient(args,workspace,{...process.env,ANTIGRAVITY_CONVERSATION_ID:crypto.randomUUID()});
    assert.equal(result.receipt.parked,true);
    log('long',{elapsed:result.ms,bytes:result.bytes,trace:result.trace});
  } finally {await service.close();}
}
