'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const modulePromise=import('../runtime/console-web/task-board.mjs');
const task=(id,dependsOn=[],extra={})=>({id,title:id,state:'ready',dependsOn,attempts:[],...extra});
const round=(id,stageId,ids,extra={})=>({id,stageId,state:'collecting',members:ids.map(taskId=>({taskId})),reviewTaskIds:ids,...extra});

test('waiting for an optional designer is visible without a connection or an acting reviewer',async()=>{
 const {buildBoard,taskProgress,taskStatus}=await modulePromise;
 for (const scope of ['stage','task']) for (const connected of [true,false]) {
  const a=task('A',[],{stageId:'S',stageHeld:scope==='stage',state:'review_ready'});
  const pending={kind:'ui_review',scope,role:'ui_reviewer',taskId:'A',roundId:'R',attemptId:'ui',waitingForDesigner:true};
  const r=round('R','S',['A'],scope==='stage'?{state:'ui_review',waitingForDesigner:true}:{});
  const board=buildBoard({tasks:[a],uiReview:{mode:'independent',pending},reviewStages:{rounds:[r]},connections:connected?
    [{role:'ui_reviewer',binding:'ui_reviewer',active:[{attemptId:'ui',taskId:'A',claimed:true}]}]:[]});
  assert.equal(board.work.length,1);
  const owner=board.workByTask.get('A');
  assert.equal(owner.connection.role,'ui_reviewer');
  assert.equal(owner.phase,'paused');
  assert.equal(owner.claimed,false);
  assert.equal(taskStatus(a,owner).text,'等待设计师接入');
  assert.equal(taskProgress(a,board.reviews.get('A'),owner).text,'等待设计师接入');
  if(scope==='stage')assert.equal(board.reviews.get('A').text,'等待设计师接入');
 }
});

test('worker search uses the current assignment after reassignment',async()=>{
 const {buildBoard,matchesTask}=await modulePromise,b=buildBoard({tasks:[task('A',[],{plannedWorkerId:'economy',currentWorkerId:'specialist'})]});
 assert.equal(matchesTask(b.tasks[0],b,{query:'specialist'}),true);assert.equal(matchesTask(b.tasks[0],b,{query:'economy'}),false);
});
test('whole-project totals remain independent of search and completed-task filters',async()=>{
 const {buildBoard,matchesTask}=await modulePromise,p={tasks:[task('A',[],{state:'accepted'}),task('B'),task('C',[],{state:'resolved'}),task('D',[],{state:'blocked'})]},b=buildBoard(p);
 assert.deepEqual(b.counts,{total:4,accepted:1,resolved:1,complete:2,brain:0,attention:1});
 assert.deepEqual(b.tasks.filter(t=>matchesTask(t,b,{filter:'active',query:'D'})).map(t=>t.id),['D']);assert.equal(b.counts.total,4);
});
test('project and active goal completion stay independent of task filters and preliminary passes', async()=>{
 const {buildBoard,matchesTask,completionPercent}=await modulePromise;
 const tasks=Array.from({length:12},(_,i)=>task('t'+i,[],{goalId:i<8?'past':'now',
  state:i===0?'resolved':i<9?'accepted':i===9?'review_ready':'ready',stageHeld:i===9}));
 const project={tasks,activeGoalId:'now',goals:{past:{id:'past',title:'历史目标',state:'completed'},now:{id:'now',title:'本次导出',state:'active'}}};
 const snapshot=()=>({...project,...require('../runtime/core/goals.cjs').summary(project)});
 const view=snapshot(),board=buildBoard(view);
 assert.equal(tasks.filter(t=>matchesTask(t,board,{goal:'past'})).length,8);
 const {overall,goal}=board.progress;
 assert.deepEqual(overall,{total:12,complete:9,held:1});
 assert.deepEqual(goal,{title:'本次导出',total:4,complete:1,held:1});
 assert.equal(completionPercent(overall.complete,overall.total),75);
 assert.equal(completionPercent(goal.complete,goal.total),25);
 // A repair adds to the denominator. Full acceptance still needs a separate goal closeout.
 tasks.push(task('fix',[],{goalId:'now'}));
 const get=()=>buildBoard(snapshot()).progress;
 assert.equal(get().goal.total,5);assert.equal(get().overall.total,13);
 for(const t of tasks.slice(9))t.state='accepted';
 assert.equal(get().goal.status,'待收尾');
 assert.equal(get().overall.held,0);
 project.goals.now.state='blocked';assert.equal(get().goal.status,'已阻塞');
 project.activeGoalId=null;assert.equal(get().goal,null);
 project.goals.next={id:'next',state:'active',title:'新目标'};
 project.activeGoalId='next';
 assert.deepEqual(get().goal,{title:'新目标',total:0,complete:0,held:0});
});

test('only a nonempty fully completed scope can show 100 percent',async()=>{
 const {completionPercent,buildBoard}=await modulePromise;
 assert.equal(completionPercent(0,0),null);
 assert.equal(completionPercent(0,3),0);
 assert.equal(completionPercent(2,3),67);
 assert.equal(completionPercent(199,200),99);
 assert.equal(completionPercent(200,200),100);
 assert.deepEqual(buildBoard().progress,{overall:{total:0,complete:0,held:0},goal:null});
});

test('repair round retains original task review badges and shows cumulative membership',async()=>{
 const {buildBoard}=await modulePromise,p={tasks:[task('A',[],{stageId:'login',stageHeld:true}),task('F',[],{stageId:'login'})],reviewStages:{rounds:[round('r1','login',['A'],{state:'completed',verdict:'needs_fix'}),round('r2','login',['A','F'],{state:'reviewing',members:[{taskId:'F'}]})]}};
 const b=buildBoard(p);assert.equal(b.counts.brain,2);assert.deepEqual([...b.stages[0].taskIds],['A','F']);assert.equal(b.reviews.get('A').text,'大脑终审中');assert.equal(b.reviews.get('F').text,'大脑终审中');
 p.reviewStages.rounds[1].state='completed';p.reviewStages.rounds[1].verdict='pass';p.tasks.forEach(t=>t.state='accepted');const passed=buildBoard(p);assert.equal(passed.counts.brain,0);assert.equal(passed.reviews.get('A').key,'passed');
});
test('topological layers show forks, joins, transitive dependencies and isolated tasks',async()=>{
 const {buildBoard}=await modulePromise,b=buildBoard({tasks:[task('D',['B','C']),task('B',['A']),task('C',['A']),task('A'),task('E')]});
 assert.deepEqual(b.layers,[['A','E'],['B','C'],['D']]);assert.equal(b.edges.length,4);assert.deepEqual(b.unresolved,[]);
});
test('cycles, affected descendants and missing dependencies remain visible',async()=>{
 const {buildBoard}=await modulePromise,b=buildBoard({tasks:[task('A',['B']),task('B',['A']),task('C',['A']),task('D',['missing']),task('E')]});
 assert.deepEqual(b.unresolved,['A','B','C','D']);assert.deepEqual(b.missing,[{from:'missing',to:'D'}]);assert.equal(b.counts.total,5);assert.deepEqual(b.layers,[['E']]);
});
test('reset audit rounds do not mark reset tasks as awaiting old brain review',async()=>{
 const {buildBoard}=await modulePromise,b=buildBoard({tasks:[task('A')],reviewStages:{rounds:[round('r1','old',['A'],{state:'reset'})]}});
 assert.equal(b.stages.length,0);assert.equal(b.reviews.get('A').key,'draft');assert.equal(b.counts.brain,0);
});

test('the board links claimed work to the exact member and keeps queued or merely online members distinct',async()=>{
 const {buildBoard,matchesTask,taskStatus,endpointName,statusTone}=await modulePromise;
 const worker={role:'worker',binding:'worker:editor',workerId:'editor',provider:'mimo',active:[{taskId:'A',claimed:true}]};
 const reviewer={role:'reviewer',binding:'reviewer',provider:'codex',active:[{taskId:'B',claimed:false}]};
 const idle={role:'worker',binding:'worker:idle',armed:true,communication:'recent',observation:{status:'busy'},active:[]};
 const p={connections:[idle,reviewer,worker],tasks:[task('A',[],{state:'running'}),task('B',[],{state:'reviewing'}),task('C')]};
 const b=buildBoard(p);
 assert.deepEqual(b.work.map(w=>[w.connection.binding,w.label,w.claimed]),[['worker:editor','执行中',true],['reviewer','待领取',false]]);
 assert.equal(endpointName(worker),'MIMO · 执行员 editor');
 assert.equal(taskStatus(p.tasks[1],b.workByTask.get('B')).text,'待小脑领取');
 assert.deepEqual(b.tasks.filter(t=>matchesTask(t,b,{filter:'inflight'})).map(t=>t.id),['A','B']);
 assert.equal(new Set(['ready','running','review_ready','reviewing','accepted','resolved','blocked','uncertain'].map(statusTone)).size,8);
 reviewer.active[0].claimed=true; worker.active=[]; p.tasks[0].state='review_ready';
 const next=buildBoard(p); assert.equal(next.work.length,1);assert.equal(next.workByTask.get('B').label,'初审中');assert.ok(!next.inFlight.has('A'));
});

test('stage work covers the current round and brain activities belong to the current client',async()=>{
 const {buildBoard}=await modulePromise;
 const p={tasks:[task('A',[],{stageId:'s',stageHeld:true}),task('B',[],{stageId:'s',stageHeld:true}),task('C')],
  reviewStages:{rounds:[round('r','s',['A','B'],{state:'reviewing',attempt:{id:'batch'}})]},
  connections:[{role:'brain',binding:'brain',clientId:'current',active:[{taskId:'阶段 s / r',attemptId:'batch',claimed:true}]}],
  usage:{activityGroups:[{kind:'planning',clientId:'former'},{kind:'other',clientId:'current',endedAt:'done'},{kind:'planning'}]}};
 const b=buildBoard(p);assert.deepEqual(b.work.map(w=>[w.label,w.stageId,w.taskIds]),[['终审中','s',['A','B']]]);
 p.connections[0].active=[];p.usage.activityGroups.push({kind:'planning',clientId:'current'});
 assert.deepEqual(buildBoard(p).work.map(w=>w.label),['规划中']);
});
test('stage and brain filters include originals awaiting repair, but exclude drafts and completed stages',async()=>{
 const {buildBoard,matchesTask}=await modulePromise,b=buildBoard({tasks:[task('A',[],{stageId:'s'}),task('B'),task('C',[],{stageId:'done',state:'accepted'})],reviewStages:{rounds:[round('r1','s',['A'],{state:'completed',verdict:'needs_fix'}),round('r2','done',['C'],{state:'completed',verdict:'pass'})]}});
 assert.equal(b.reviews.get('A').key,'repair');assert.deepEqual(b.tasks.filter(t=>matchesTask(t,b,{filter:'brain'})).map(t=>t.id),['A']);assert.equal(matchesTask(b.tasks[0],b,{stage:'done'}),false);
});

test('wall time spans retries and waits, ending at acceptance or replacement',async()=>{
 const {taskSpan,formatElapsed}=await modulePromise;
 const start='2026-12-28T10:00:00Z',end='2026-12-29T11:02:03Z',v=task('T');
 assert.equal(taskSpan(v).pending,true);
 v.attempts.push({startedAt:start,settled:true},{startedAt:'2026-12-28T10:05:00Z'});
 for(const state of ['running','review_ready','reviewing','blocked','uncertain','ready']){
  assert.deepEqual(taskSpan({...v,state}),{start,end:null,live:true,pending:false});
 }
 v.state='accepted';
 assert.equal(taskSpan(v).live,false);
 assert.equal(formatElapsed(Date.parse(taskSpan(v).end)-Date.parse(start)),'—');
 v.completedAt=end;
 assert.equal(formatElapsed(Date.parse(taskSpan(v).end)-Date.parse(start)),'25:02:03');
 v.state='resolved';delete v.completedAt;v.resolution={resolvedAt:end};
 assert.deepEqual(taskSpan(v),{start,end,live:false,pending:false});
 assert.equal(formatElapsed(-1),'—');assert.equal(formatElapsed(999),'00:00:00');
});

test('progress follows the current attempt without carrying reports across retries and reviews',async()=>{
 const {taskProgress}=await modulePromise;
 const v=task('T',[],{state:'running',attempts:[{role:'worker',claimedBy:'w',progress:{stage:'testing',summary:'运行用例'}}]});
 assert.equal(taskProgress(v).text,'测试中 · 运行用例');
 v.attempts[0].settled=true;v.state='review_ready';
 assert.equal(taskProgress(v).phase,1);assert.equal(taskProgress(v).report,null);
 v.state='reviewing';v.attempts.push({role:'reviewer'});
 assert.equal(taskProgress(v).text,'待小脑领取');
 v.attempts[1].claimedBy='r';
 assert.equal(taskProgress(v).text,'已领取，暂无进度上报');
 v.attempts[1].settled=true;v.state='ready';
 assert.equal(taskProgress(v).text,'等待再次执行');
 v.stageHeld=true;
 const final=taskProgress(v,{key:'reviewing',text:'大脑终审中'});
 assert.equal(final.phase,2);assert.equal(final.text,'大脑终审中');
 v.state='accepted';
 assert.equal(taskProgress(v).text,'已验收');
});
