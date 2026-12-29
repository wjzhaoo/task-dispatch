'use strict';
// Invoked by performance-benchmark.cjs in an isolated test home. Playwright
// and an installed Chrome are optional development tools, never runtime deps.
const fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto');
const assert=require('node:assert/strict');
const {promisify}=require('node:util'), {execFile}=require('node:child_process');
const {atomic}=require('../runtime/core/storage.cjs');
const {initialize}=require('../runtime/wizard.cjs');
const registry=require('../runtime/core/service-registry.cjs');
const {create}=require('../runtime/core/project-setup.cjs');
const {serve}=require('../runtime/server.cjs');

// The fixture uses the regular project snapshot and stream, without dispatching work.
async function checkCompletion(page,service,projectId,sampleTasks) {
  const summary=page.locator('#completion-summary');
  const percentages=summary.locator('.completion-percent');
  const update=async change=>{
    service.store.change(state=>change(state.projects[projectId]));
    // The service coalesces changes, so the next snapshot can already be
    // newer than the one written by the fixture. Check the actual UI below.
    await page.waitForFunction(rev=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=rev,
      service.store.state.revision);
  };
  const checkRatio=async(project,goal)=>{
    assert.deepEqual(await percentages.allTextContents(),[project,goal]);
    assert.deepEqual(await summary.locator('progress').evaluateAll(elements=>elements.map(el=>el.getAttribute('aria-label'))),
      ['项目总进度','当前目标进度']);
  };
  assert.equal(await summary.isVisible(),false);
  await page.locator('[data-tab="overview"]').click();
  await summary.getByText('暂无当前目标').waitFor();
  await update(p=>{
    const tasks=sampleTasks(12);
    const base=Date.now()-95*60000, at=minute=>new Date(base+minute*60000).toISOString();
    const round=(id,goalId,ids,start,end)=>({id,stageId:id,goalId,milestone:id,round:1,state:'completed',
      verdict:'pass',reviewTaskIds:ids,members:ids.map(taskId=>({taskId})),
      attempt:{id:'review-'+id,role:'brain',settled:true,startedAt:at(start),settledAt:at(end)}});
    p.reviewStages={
      past:round('past','past',Object.keys(tasks).slice(1,8),57,72),
      latest:round('latest','now',['item8'],87,90)
    };
    for(const [index,t] of Object.values(tasks).entries()) {
      t.goalId=index<8?'past':'now';
      t.state=index===0?'resolved':index<9?'accepted':index===9?'review_ready':'ready';
      if(index<9) {
        const stop=index===0?7:index===8?90:72;
        if(index===0)t.resolution={resolvedAt:at(stop),replacementTaskId:'item1'};
        else t.completedAt=at(stop);
        t.attempts=[{role:'worker',id:'elapsed-'+index,contractRevision:1,settled:true,
          startedAt:at(index===8?72:7*index),settledAt:at(index===8?87:7*(index+1))}];
      }
      if(index===9)t.stageHeld=true;
    }
    p.tasks=tasks;
    p.goals={past:{id:'past',title:'历史目标',state:'completed'},now:{id:'now',title:'批量导出',state:'active'}};
    p.activeGoalId='now';
  });
  await checkRatio('75%','25%');
  const estimates=summary.locator('.completion-estimate');
  const expected=Array(2).fill('预计剩余 约 22 分钟');
  assert.match(await estimates.last().textContent(),/参考项目 9 项/);
  assert.doesNotMatch(await estimates.first().textContent(),/样本少/);
  assert.deepEqual(await estimates.locator('span:first-child').allTextContents(),expected);
  for(const value of await estimates.allTextContents())assert.match(value,/预计完成 .*\d\d:\d\d/);
  const home=await page.context().newPage();
  try {
    await home.goto(new URL('/catalog/',page.url()).href);
    await home.locator('.project-card').filter({hasText:service.store.state.projects[projectId].title}).getByText(expected[0],{exact:true}).waitFor({timeout:8000});
  } finally {await home.close();}
  assert.deepEqual(await summary.locator('.completion-held').allTextContents(),Array(2).fill('初审通过，待终审 1 项'));
  assert.deepEqual(await summary.locator('progress').evaluateAll(list=>list.map(el=>[el.value,el.max])),[[9,12],[1,4]]);
  await page.locator('[data-tab="tasks"]').click();
  await page.locator('#task-clear').click();
  await page.locator('#task-goal').selectOption('past');
  await page.locator('#task-search').fill('item1');
  await checkRatio('75%','25%');
  assert.deepEqual(await estimates.locator('span:first-child').allTextContents(),expected);
  await page.setViewportSize({width:390,height:844});
  await page.locator('#theme-toggle').click();
  assert.ok(await summary.evaluate(el=>[el,...el.querySelectorAll('.completion-meter,.completion-top')].every(e=>e.scrollWidth<=e.clientWidth)));
  await update(p=>{p.paused=true;});
  assert.ok((await estimates.allTextContents()).every(v=>v.includes('已暂停')&&!v.includes('预计完成')));
  await update(p=>{p.paused=false;p.tasks.repair={...p.tasks.item11,id:'repair',title:'补修',dependsOn:['item11']};});
  await checkRatio('69%','20%');
  assert.deepEqual(await estimates.locator('span:first-child').allTextContents(),Array(2).fill('预计剩余 约 32 分钟'));
  await update(p=>{
    for(const t of Object.values(p.tasks))if(t.goalId==='now'){t.state='accepted';delete t.stageHeld;}
  });
  await checkRatio('100%','100%');
  assert.ok((await estimates.allTextContents()).every(v=>!v.includes('预计完成')));
  assert.equal(await summary.locator('.completion-held').count(),0);
  assert.equal(await summary.locator('.completion-status').textContent(),'待收尾');
  await update(p=>{
    p.goals.now.state='completed';
    p.goals.next={id:'next',title:'新目标',state:'active'};
    p.activeGoalId='next';
  });
  assert.equal(await summary.locator('.completion-name').textContent(),'新目标');
  assert.equal(await summary.locator('.completion-empty').textContent(),'暂无任务');
  await update(p=>{p.tasks.newTask={...sampleTasks(1).item0,id:'newTask',goalId:'next'};});
  assert.match(await estimates.last().textContent(),/参考项目 9 项/);
  await update(p=>{p.tasks={newTask:p.tasks.newTask};p.reviewStages={};});
  assert.ok((await estimates.allTextContents()).every(v=>v.includes('暂无有效耗时样本')));
  const timeAgo=minutes=>new Date(Date.now()-minutes*60000).toISOString();
  await update(p=>{
    p.tasks.previous={...p.tasks.newTask,id:'previous',state:'accepted',completedAt:timeAgo(10),
      attempts:[{role:'worker',id:'old',contractRevision:1,startedAt:timeAgo(20),settled:true,settledAt:timeAgo(10)}]};
    p.tasks.newTask.state='running';
    p.tasks.newTask.attempts=[{role:'worker',id:'live',contractRevision:1,startedAt:timeAgo(3.25),settled:false}];
  });
  assert.deepEqual(await estimates.locator('span:first-child').allTextContents(),Array(2).fill('预计剩余 约 7 分钟'));
  assert.match(await estimates.last().textContent(),/参考当前目标 1 项 · 样本少/);
  await update(p=>{
    const t=p.tasks.newTask;
    t.state='accepted';
    t.completedAt=timeAgo(0);
    Object.assign(t.attempts[0],{settled:true,settledAt:t.completedAt});
  });
  assert.ok((await estimates.allTextContents()).every(v=>/实际完成 .*\d\d:\d\d/.test(v)&&!v.includes('预计剩余')));
  await update(p=>{p.activeGoalId=null;p.goals={};p.tasks={};p.reviewStages={};});
  assert.deepEqual(await summary.locator('.completion-empty').allTextContents(),['暂无任务','暂无当前目标']);
  assert.equal(await percentages.count(),0);
}

module.exports=async function browserCheck(root,sampleTasks,traceClient) {
  const {chromium}=require('playwright');
  const home=require('node:os').homedir();
  assert.equal(path.dirname(root),home);
  assert.equal(path.dirname(home),path.resolve('tmp'));
  const workspace=path.join(root,"首连's 示例"),data=path.join(root,'active-service');
  fs.mkdirSync(workspace);
  initialize(data);
  const errors=[],streams=[],metrics={scenario:'browser',ensures:0,overview:[],projects:[],joinMs:[],cliMs:[],readyMs:[]};
  let service,catalog,browser,context;
  const start=async()=>{
    const adapter={resolveTurn:async()=>'test-turn',read:async b=>({thread:{id:b.threadId,cwd:workspace,status:{type:'idle'}},turns:[]}),
      verify:async b=>adapter.read(b),send:async()=>{throw Error('No real delivery');}};
    service=await serve(data,{wakeAdapter:{forProvider:()=>adapter}});
    service.server.on('request',req=>{
      if(req.url.startsWith('/admin/api/stream'))streams.push({last:req.headers['last-event-id']||null,cursor:new URL(req.url,'http://localhost').searchParams.get('cursor')});
    });
  };
  try {
    await start();
    const {projectId}=create(service.dispatcher,{workspace,title:'浏览器首连',objective:'验收',commandId:crypto.randomUUID()});
    service.store.change(s=>{
      const tasks=sampleTasks(50);
      for(const task of Object.values(tasks))task.state='accepted';
      s.projects[projectId].tasks=tasks;
    });
    for(let i=1;i<20;i++){
      const dir=path.join(root,'fixture'+i),work=path.join(root,'workspace'+i);
      initialize(dir);fs.mkdirSync(work);
      const p={id:'p'+i,workspace:work,mode:'desktop',maxTurns:null,turns:0,projectBudgetEnabled:false,tasks:sampleTasks(50)};
      atomic(path.join(dir,'state.json'),{version:2,revision:1,projects:{[p.id]:p},events:[]});
      registry.register(dir,[work],{home});
    }
    registry.register(data,[workspace],{home});
    catalog=await require('../runtime/catalog-console.cjs').serve({registryOptions:{home}});
    const url=catalog.createTicket(),origin=new URL(url).origin;
    const channel=process.env.TD_TEST_BROWSER || (process.platform==='win32' ? 'msedge' : 'chrome');
    metrics.channel=channel;
    console.log('Starting isolated '+channel);
    browser=await chromium.launch({
      channel,headless:true,timeout:20000,
      args:['--disable-background-networking','--disable-component-update','--no-first-run','--disable-sync']
    });
    metrics.browserVersion=browser.version();
    context=await browser.newContext({viewport:{width:1440,height:1024},acceptDownloads:false});
    console.log('Opening local catalog');
    await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    const page=context.pages()[0]||await context.newPage();
    page.setDefaultTimeout(13000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('response',async response=>{
      const api=new URL(response.url()).pathname.split('/').at(-1);
      if(api==='ensure')metrics.ensures++;
      if(['overview','projects'].includes(api)) {
        try { metrics[api].push((await response.body()).length); } catch { errors.push('missing response body: '+api); }
      }
    });
    // Exercise the Clipboard API without reading or overwriting the user's clipboard.
    await page.addInitScript(()=>{
      window.copies=[];
      Object.defineProperty(navigator,'clipboard',{value:{async writeText(value){
        if(window.denyCopy)throw Error('Permission denied');
        window.copies.push(value);
      }}});
      window.framesSeen=[];window.snapshotCount=0;window.resets=0;
      new MutationObserver(()=>{
        if(!window.homeAt && document.querySelectorAll('#cards .project-card').length===20)window.homeAt=performance.now();
        if(window.enterAt && !window.teamAt && document.querySelector('#project-team .team-member'))window.teamAt=performance.now();
      }).observe(document,{childList:true,subtree:true});
      document.addEventListener('click',e=>{
        if(e.target.textContent==='进入控制台')window.enterAt=performance.now();
      },true);
      const Original=window.EventSource;
      window.EventSource=class extends Original {
        constructor(...args){
          super(...args);
          this.addEventListener('event',e=>window.framesSeen.push(JSON.parse(e.data).sequence));
          this.addEventListener('snapshot',()=>window.snapshotCount++);
          this.addEventListener('reset',()=>window.resets++);
        }
      };
    });
    const t=performance.now();
    await page.goto(url,{waitUntil:'domcontentloaded',timeout:13000});
    await page.waitForFunction(()=>document.querySelectorAll('#cards .project-card').length===20);
    metrics.homeMs=Math.round(performance.now()-t);
    const target=page.locator('#cards .project-card').filter({hasText:path.basename(workspace)});
    if(process.env.TD_TEST_TASK_PROGRESS==='1') {
      assert.equal(await target.locator('.completion-percent').textContent(),'100%');
      const offline=page.locator('#cards .project-card').filter({hasText:'workspace19'});
      assert.equal(await offline.locator('.completion-percent').textContent(),'74%');
      assert.match(await offline.locator('.completion-estimate').textContent(),/服务离线/);
    }
    const open=performance.now();
    await target.getByText('进入控制台').click();
    await page.waitForFunction(()=>!!window.teamAt);
    metrics.openMs=Math.round(performance.now()-open);
    metrics.dom=await page.evaluate(()=>({home:Math.round(window.homeAt),open:Math.round(window.teamAt-window.enterAt),
      resources:performance.getEntriesByType('resource').filter(e=>e.startTime>=window.enterAt && e.startTime<=window.teamAt)
        .map(e=>({api:new URL(e.name).pathname.split('/').at(-1),start:Math.round(e.startTime-window.enterAt),ms:Math.round(e.duration)}))
        .filter(e=>['projects','ensure','overview'].includes(e.api))}));
    await page.waitForFunction(()=>window.snapshotCount>0);
    const quick=await page.locator('.team-member select').count()===3;
    metrics.quick=quick;
    assert.equal(quick,typeof service.admin.desktop.planMany==='function');
    await page.evaluate(()=>{
      window.changes={tasks:0,events:0};
      for(const key of Object.keys(window.changes))new MutationObserver(records=>{window.changes[key]+=records.length;})
        .observe(document.querySelector('#tab-'+key),{subtree:true,childList:true});
    });
    const emit=summary=>service.monitor.record('fixture_event',{projectId,summary});
    emit('断流前基准');
    await page.waitForFunction(()=>window.framesSeen.length>0);
    const before=await page.evaluate(()=>window.snapshotCount);
    await page.waitForFunction(n=>window.snapshotCount>n,before);
    metrics.refreshMs=[];
    for(const state of ['blocked','accepted']){
      service.store.change(s=>{
        const task=s.projects[projectId].tasks.item37;
        task.state=state;task.title='项目验收 37 已刷新';
      });
      const committed=performance.now();
      await page.waitForFunction(revision=>document.querySelector('#revision').textContent.startsWith('revision '+revision+' '),
        service.store.state.revision);
      metrics.refreshMs.push(Math.round(performance.now()-committed));
    }
    metrics.hidden=await page.evaluate(()=>window.changes);
    const last=await page.evaluate(()=>window.framesSeen.at(-1));
    for(const stream of service.admin.streams)stream.res.end();
    await page.waitForFunction(()=>document.querySelector('#live').textContent.includes('中断'));
    emit('断流补发甲'); emit('断流补发乙');
    await page.waitForFunction(n=>window.framesSeen.at(-1)>=n,service.monitor.sequence);
    metrics.replay=await page.evaluate(()=>window.framesSeen.length-new Set(window.framesSeen).size);
    metrics.forwarded=streams.at(-1).last===String(last);
    await page.locator('[data-tab="events"]').click();
    for(const label of ['断流前基准','断流补发甲','断流补发乙']){
      await page.getByText(label,{exact:true}).waitFor();
      assert.equal(await page.getByText(label,{exact:true}).count(),1);
    }
    await page.locator('#pause-events').click();
    emit('暂停时新增');
    await page.waitForFunction(()=>document.querySelector('#pause-events').textContent.includes('1'));
    const pausedAt=await page.evaluate(()=>window.snapshotCount);
    await page.waitForFunction(n=>window.snapshotCount>n,pausedAt);
    metrics.pausedVisible=await page.getByText('暂停时新增',{exact:true}).count();
    if (quick) assert.equal(metrics.pausedVisible,0);
    await page.locator('#pause-events').click();
    await page.getByText('暂停时新增',{exact:true}).waitFor();
    await page.locator('[data-tab="tasks"]').click();
    await page.locator('#task-search').fill('item37');
    await page.getByText('项目验收 37 已刷新',{exact:false}).first().waitFor();
    const taskAt=await page.evaluate(()=>{window.changes.tasks=0;return window.snapshotCount;});
    await page.waitForFunction(n=>window.snapshotCount>n,taskAt);
    metrics.visibleTaskChanges=await page.evaluate(()=>window.changes.tasks);
    assert.equal(await page.locator('#task-search').inputValue(),'item37');
    if(quick)assert.equal(metrics.visibleTaskChanges,0);
    await page.locator('[data-tab="overview"]').click();

    async function copy(role,provider) {
      const member=page.locator('.team-member').filter({hasText:role});
      const index=await page.evaluate(()=>window.copies.length),start=performance.now();
      if(quick)await member.locator('select').selectOption(provider);
      await member.getByText('复制加入邀请').click();
      if(!quick) {
        await page.locator('#invitation-platform').selectOption(provider);
        await page.locator('#copy-invitation').click();
        await page.locator('#invitation-done').click();
      }
      await page.waitForFunction(i=>window.copies.length>i,index);
      metrics.joinMs.push(Math.round(performance.now()-start));
      return page.evaluate(()=>window.copies.at(-1));
    }

    // Optional diagnostic run: separate CLI time from the browser's own
    // refresh delay and compare both builds at the same launch interval.
    const trace=process.env.TD_TEST_TRACE==='1';
    const interval=Number(process.env.TD_TEST_INTERVAL_MS||0);
    assert.ok(Number.isFinite(interval) && interval>=0 && interval<=10000);
    let previousLaunch;
    if(trace)metrics.traces=[];
    const startGoal=page.locator('#project-goals').getByRole('button',{name:'开始',exact:true});
    assert.equal(await startGoal.isDisabled(),true);
    const platform=label=>page.getByLabel(label+'接收平台',{exact:true});
    if(quick) {
      await platform('大脑').selectOption('antigravity');
      assert.equal(await platform('小脑初审').inputValue(),'any');
      assert.equal(await platform('执行员').inputValue(),'any');
    }
    for(const [role,label,provider] of [['reviewer','小脑初审','codex'],['worker','执行员','antigravity'],['brain','大脑','antigravity']]) {
      const invite=await copy(label,provider);
      await join(invite,role,provider,label,3);
      assert.equal(await startGoal.isEnabled(),role==='brain');
    }

    async function join(invite,role,provider,label,total) {
      const line=invite.split('\n').find(s=>s.startsWith('node '));
      assert.ok(line.includes('connect --provider '+provider+' --role '+role));
      // Parse only the known quoted paths and flags from this local fixture, never invoke a shell.
      const args=line.slice(5).match(/'(?:[^']|'')*'|[^ ]+/g).map(a=>a.startsWith("'")?a.slice(1,-1).replaceAll("''","'"):a);
      assert.equal(path.resolve(args[0]),path.resolve('runtime/desktop-client.cjs'));
      assert.equal(args[args.indexOf('--workspace')+1],workspace);
      assert.equal(args[args.indexOf('--data')+1],data);
      const env={...process.env,[provider==='codex'?'CODEX_THREAD_ID':'ANTIGRAVITY_CONVERSATION_ID']:crypto.randomUUID()};
      if (quick && total===3 && role!=='brain') await platform('大脑').focus();
      const pause=previousLaunch+interval-performance.now();
      if (pause>0) await require('node:timers/promises').setTimeout(pause);
      const cliAt=previousLaunch=performance.now();
      const result=trace ? await traceClient(args,workspace,env) :
        await promisify(execFile)(process.execPath,args,{env,cwd:workspace,windowsHide:true});
      const readyAt=performance.now();
      metrics.cliMs.push(Math.round(readyAt-cliAt));
      if(trace)metrics.traces.push(result.trace);
      assert.equal((trace ? result.receipt : JSON.parse(result.stdout)).parked,true);
      await page.waitForFunction(({count,label,total})=>{
        const team=document.querySelector('#project-team');
        const row=[...team.querySelectorAll('.team-member')].find(el=>el.querySelector('h3')?.textContent===label);
        return row?.querySelector('small.subtle') && team.textContent.includes('已就绪 '+count+' / '+total);
      },{count:Object.keys(service.store.state.projects[projectId].bindings).length,label,total});
      metrics.readyMs.push(Math.round(performance.now()-readyAt));
      if(quick && total===3 && role!=='brain'){
        assert.equal(await platform('大脑').inputValue(),'antigravity');
        assert.equal(await platform('大脑').evaluate(node=>node===document.activeElement),true);
      }
    }
    assert.equal(service.store.state.projects[projectId].activeGoalId,null);
    async function addExtra() {
      await page.getByRole('button',{name:'调整成员',exact:true}).click();
      await page.locator('#team-add').click();
      const extra=page.locator('#team-workers .setup-worker').last();
      await extra.locator('input[name=workerId]').fill('extra');
      await extra.locator('input[name=capability]').fill('general');
      await extra.locator('input[name=responsibilities]').fill('补充检查');
      await page.locator('#team-form button[type=submit]').click();
      await page.getByText('补充检查',{exact:true}).waitFor();
    }
    await addExtra();
    if(quick) {
      const extra=page.locator('.team-member').filter({hasText:'补充检查'});
      await extra.getByText('预览',{exact:true}).click();
      await page.locator('#invitation-dialog[open]').waitFor();
      assert.match(await page.locator('#invitation-text').inputValue(),/--worker-id extra/);
      await page.locator('#invitation-done').click();
      await page.evaluate(()=>{window.denyCopy=true;});
      await extra.getByText('复制加入邀请').click();
      await page.locator('#invitation-dialog[open]').waitFor();
      assert.match(await page.locator('#copy-invitation').textContent(),/Ctrl\+C/);
      await page.locator('#invitation-done').click();
      await page.evaluate(()=>{window.denyCopy=false;});
    }
    if(quick) {
      const first=await copy('补充检查','codex');
      assert.match(first,/--worker-id extra/);
      const getId=()=>require('../runtime/core/project-setup.cjs').joinId(service.store.state.projects[projectId],'worker:extra');
      const oldId=getId();assert.ok(oldId && first.includes(oldId));
      await page.getByRole('button',{name:'调整成员',exact:true}).click();
      await page.locator('#team-workers .setup-worker').last().getByText('移除').click();
      await page.locator('#team-form button[type=submit]').click();
      await page.getByText('补充检查',{exact:true}).waitFor({state:'detached'});
      assert.ok(!getId());
      await addExtra();
      assert.notEqual(getId(),oldId);
      const second=await copy('补充检查','codex');
      assert.ok(second.includes(getId()) && !second.includes(oldId));
      assert.throws(()=>service.admin.desktop.attach({role:'worker',workerId:'extra',workspace,joinInvitationId:oldId,
        capabilities:['general'],clientId:'expired-fixture',token:'f'.repeat(64)}),/邀请无效/);
      assert.equal(Object.keys(service.store.state.projects[projectId].bindings).length,3);
      assert.equal(await startGoal.isDisabled(),true);
      await join(second,'worker','codex','执行员 · extra',4);
      assert.equal(service.store.state.projects[projectId].bindings['worker:extra'].provider,'codex');
      assert.equal(await startGoal.isEnabled(),true);
      assert.equal(service.store.state.projects[projectId].activeGoalId,null);
      assert.equal(metrics.ensures,1);
      assert.equal(metrics.projects.length,1);
    }
    // Exercise the official snapshot, SSE and task views with a controlled attempt.
    if (process.env.TD_TEST_TASK_PROGRESS==='1') {
      const start=Date.now()-125000, stamp=ms=>new Date(start+ms).toISOString();
      const original=service.store.state.projects[projectId];
      const oldTask=structuredClone(original.tasks.item37), oldStages=structuredClone(original.reviewStages);
      const change=fn=>service.store.change(state=>{
        const p=state.projects[projectId];
        fn(p.tasks.item37,p.bindings.worker.clientId,p);
      });
      change((task,clientId,p)=>{
        task.title='验证批量导出结果';
        task.stageId='export';task.state='running';
        p.reviewStages={round1:{id:'round1',stageId:'export',milestone:'批量导出',state:'collecting',
          members:[{taskId:task.id}],reviewTaskIds:[task.id]}};
        task.attempts=[{role:'worker',id:'clock-test',contractRevision:task.contractRevision,startedAt:stamp(0),claimedAt:stamp(1000),claimedBy:clientId,settled:false,
          progress:{stage:'testing',at:stamp(120000),summary:'核对导出结果'}}];
      });
      const work=page.locator('#current-work .work-link').filter({hasText:'核对导出结果'});
      await work.waitFor();
      assert.match(await work.locator('.task-elapsed').textContent(),/^00:02:/);
      await work.click();
      const card=page.locator('.board-task[data-task-id="item37"]');
      await card.getByText('测试中 · 核对导出结果',{exact:true}).waitFor();
      assert.equal(await card.locator('[aria-current="step"]').textContent(),'执行');
      assert.ok(await card.evaluate(el=>el.scrollHeight<=el.clientHeight));
      const first=await card.locator('.task-elapsed').textContent();
      assert.match(first,/^00:02:/);
      await page.waitForFunction(value=>document.querySelector('[data-task-id="item37"] .task-elapsed').textContent!==value,first);
      assert.match(await page.locator('#task-detail').textContent(),/进度上报时间/);
      await page.locator('[data-board-view="list"]').click();
      await page.setViewportSize({width:390,height:844});
      assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth));
      change(task=>{task.state='review_ready';Object.assign(task.attempts[0],{settled:true,settledAt:stamp(123000)});});
      await card.getByText('待初审',{exact:true}).first().waitFor();
      assert.equal(await card.locator('[aria-current="step"]').textContent(),'初审');
      assert.doesNotMatch(await card.textContent(),/核对导出结果/);
      change((task,clientId,p)=>{
        task.stageHeld=true;
        p.reviewStages.round1.state='reviewing';
        p.reviewStages.round1.attempt={id:'final-clock',claimedBy:p.bindings.brain.clientId,startedAt:stamp(123000),settled:false};
      });
      await card.locator('[aria-current="step"]').filter({hasText:'终审'}).waitFor();
      assert.match(await page.locator('#current-work').textContent(),/本轮历时/);
      change((task,clientId,p)=>{
        task.state='accepted';task.completedAt=stamp(124000);delete task.stageHeld;
        const round=p.reviewStages.round1;
        round.state='completed';round.verdict='pass';round.attempt.settled=true;round.attempt.settledAt=task.completedAt;
      });
      await card.getByText('00:02:04',{exact:true}).waitFor();
      assert.equal(await card.locator('[data-live-start]').count(),0);
      assert.deepEqual(await page.locator('#task-detail .task-elapsed').allTextContents(),['00:02:04','00:00:01','00:02:03']);
      await page.setViewportSize({width:1440,height:1024});
      await page.locator('[data-tab="events"]').click();
      await page.locator('#clear-filter').click();
      await page.locator('[data-tab="overview"]').click();
      service.store.change(state=>{
        const p=state.projects[projectId];
        p.tasks.item37=oldTask;
        if (oldStages) p.reviewStages=oldStages;
        else delete p.reviewStages;
      });
      metrics.taskProgress=true;
    }
    const resets=await page.evaluate(()=>window.resets);
    for(const stream of service.admin.streams)stream.res.end();
    await page.waitForFunction(()=>document.querySelector('#live').textContent.includes('中断'));
    for(let i=0;i<1005;i++)emit('过期游标 '+i);
    await page.waitForFunction(n=>window.resets>n,resets);
    await page.locator('[data-tab="events"]').click();
    await page.getByText('过期游标 1004',{exact:true}).waitFor();
    const prior=await page.evaluate(()=>window.resets);
    await service.close();
    await start();
    await page.waitForFunction(n=>window.resets>n,prior);
    emit('重启后补发');
    await page.getByText('重启后补发',{exact:true}).waitFor();
    metrics.resets=await page.evaluate(()=>window.resets);
    if(process.env.TD_TEST_TASK_PROGRESS==='1') {
      await checkCompletion(page,service,projectId,sampleTasks);
      metrics.completionProgress=true;
    }
    assert.deepEqual(errors,[]);
    if(quick) {
      assert.equal(metrics.replay,0);
      assert.equal(metrics.forwarded,true);
      assert.deepEqual(metrics.hidden,{tasks:0,events:0});
    }
    console.log(JSON.stringify(metrics));
  } catch(error) {
    console.error({metrics,errors});
    throw error;
  } finally {
    await context?.close();await browser?.close();
    await catalog?.close();
    await service?.close();
  }
};
