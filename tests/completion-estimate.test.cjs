'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { completionEstimates } = require('../runtime/core/completion-estimate.cjs');
const board = import('../runtime/console-web/task-board.mjs');

const min = 60000, now = new Date(2026, 11, 31, 23, 55).getTime();
const stamp = offset => new Date(now + min * offset).toISOString();
const worker = (start, stop) => ({ role:'worker', startedAt:stamp(start),
  ...(stop === undefined ? {settled:false} : {settled:true, settledAt:stamp(stop)}) });
const done = (start, stop, goalId = 'g') => ({
  state:'accepted', goalId, attempts:[worker(start,stop)], completedAt:stamp(stop)
});
const ready = (extra = {}) => ({ state:'ready', goalId:'g', attempts:[], ...extra });
function forecast(tasks, extra = {}, options = {}) {
  const p = { activeGoalId:'g', goals:{g:{id:'g',state:'active'}}, tasks, ...extra };
  return completionEstimates(p, { now, ...options });
}

test('uses the exact remaining count and valid observations, not the rounded percentage', () => {
  const tasks = [done(-80,-70), done(-40,-20), ready(), ready(), ready()];
  const { overall, goal } = forecast(tasks);
  assert.equal(overall.remainingMs, 45 * min);
  assert.equal(overall.samples, 2);
  assert.deepEqual(goal, overall);
  const added = forecast([...tasks,ready()]).overall;
  assert.equal(added.remainingMs, 60 * min);
  assert.equal(forecast([done(-10,0),ready({state:'accepted'}),ready()]).overall.remainingMs,10*min);
});

test('shared final acceptance and replacement windows do not double count elapsed time', () => {
  const a = done(-36,-6), b = done(-21,-6);
  const resolved = { state:'resolved',goalId:'g',attempts:[worker(-40,-39)],resolution:{resolvedAt:stamp(-6)} };
  const {overall} = forecast([a,b,resolved,ready(),ready(),ready()]);
  assert.equal(overall.samples,3);
  assert.equal(overall.remainingMs,34*min);
  const invalid = [done(-15,-20),done(1,10),{...a,completedAt:'bogus'},ready({state:'resolved'})];
  assert.equal(forecast([...invalid,ready()]).overall.status,'insufficient');
});

test('the same unfinished tasks have the same ETA, even with a slow first task in a new goal', () => {
  const old = done(-80,-70,'past');
  const {overall,goal} = forecast([old,done(-30,-10),ready()]);
  assert.deepEqual(overall,goal);
  assert.equal(goal.remainingMs,15*min);
  assert.equal(goal.source,'project');
  assert.equal(goal.fewSamples,true);
  const enough = [old,done(-65,-45),done(-43,-23),done(-22,-2),ready()];
  const local = forecast(enough);
  assert.deepEqual(local.overall,local.goal);
  assert.equal(local.goal.source,'goal');
  assert.equal(local.goal.fewSamples,false);
  assert.equal(local.goal.remainingMs,20*min);
  assert.deepEqual(forecast(enough, {}, {includeGoal:false}),{overall:local.overall});
  const fallback = forecast([old,ready(),ready()]).goal;
  assert.equal(fallback.source,'project');
  assert.equal(fallback.remainingMs,20*min);
  assert.equal(forecast([old]).goal.status,'empty');
  assert.equal(forecast([old,ready()],{activeGoalId:null}).goal,undefined);
});

test('mixed task sets share one pace but count only the work left in each scope', () => {
  const {overall,goal} = forecast([done(-30,-20,'past'),done(-20,-5),ready(),ready({goalId:'other'})]);
  assert.equal(overall.remainingMs,25*min);
  assert.equal(goal.remainingMs,12.5*min);
  assert.equal(goal.source,'project');
});

test('uses the remaining review phases, counting a shared in-flight final only once', async()=>{
  const tasks = [done(-45,-15),done(-32,-15)];
  tasks[0].attempts = [worker(-45,-37),{...worker(-37,-32),role:'reviewer'}];
  tasks[1].attempts = [worker(-32,-24),{...worker(-24,-19),role:'reviewer'}];
  const reviewStages = { first:{goalId:'g',state:'completed',verdict:'pass',
    attempt:{...worker(-19,-15),role:'brain'}} };
  const held = ready({stageHeld:true,state:'review_ready'});
  const waiting = ready({state:'review_ready'});
  const next = forecast([...tasks, held, waiting, ready()],{reviewStages});
  // Per task: 8 minutes of work, 5 of preliminary review, 2 of shared final.
  assert.equal(next.goal.remainingMs,(2+7+15)*min);
  reviewStages.next = {goalId:'g',state:'reviewing',reviewTaskIds:['a','b'],attempt:{...worker(-1),role:'brain'}};
  const {goal} = forecast([...tasks,held,held],{reviewStages});
  assert.equal(goal.runningBudgetMs,4*min);
  const {estimateText} = await board;
  assert.deepEqual(estimateText(goal,now),['预计剩余 约 3 分钟','预计完成 今天 23:58']);
  assert.match(estimateText(goal,now+4*min)[0],/超出/);
});

test('countdown keeps the finish time fixed across midnight and never consumes a later task',async()=>{
  const inFlight=ready({state:'running',attempts:[worker(-3)]});
  const tasks=[done(-30,-20),inFlight,ready()];
  const {goal}=forecast(tasks);
  const {estimateText}=await board;
  assert.deepEqual(estimateText(goal,now),['预计剩余 约 17 分钟','预计完成 2027年1月1日 00:12']);
  assert.deepEqual(estimateText(goal,now+min),['预计剩余 约 16 分钟','预计完成 2027年1月1日 00:12']);
  assert.deepEqual(forecast(tasks,{}, {now:now+min}).goal,goal);
  assert.match(estimateText(goal,now+8*min)[0],/超出/);
  assert.match(estimateText(goal,now,false)[0],/中断/);
  const retry = ready({state:'running',attempts:[worker(-30,-20),worker(-2)]});
  assert.match(estimateText(forecast([tasks[0],retry]).goal,now)[0],/8 分钟/);
});

test('missing, paused, offline and blocked scopes never produce an absolute ETA',async()=>{
  const {estimateText}=await board;
  const tasks=[done(-20,-10),ready()];
  for (const [estimate,expected] of [
    [forecast([]).overall,'empty'], [forecast([ready()]).goal,'insufficient'],
    [forecast(tasks,{paused:true}).goal,'paused'],[forecast(tasks,{}, {online:false}).overall,'offline'],
    [forecast(tasks,{}, {blocked:true}).overall,'blocked'],
    [forecast(tasks,{projectBudgetEnabled:true,turns:5,maxTurns:5},{includeGoal:false}).overall,'blocked'],
    [forecast(tasks,{reviewStages:[{state:'blocked',goalId:'g'}]}).goal,'blocked'],
    [forecast(tasks,{activeGoalId:null,startup:{state:'waiting'}}).overall,'waiting'],
    [forecast([...tasks,ready({state:'uncertain'})]).goal,'blocked'],
    [forecast(tasks,{goals:{g:{state:'blocked'}}}).goal,'blocked']
  ]) {
    assert.equal(estimate.status,expected);
    assert.equal(estimateText(estimate,now).length,1);
  }
  const finished = forecast([done(-30,-10),done(-10,-2)],{paused:true}).overall;
  assert.deepEqual(estimateText(finished,now),['任务已完成','实际完成 今天 23:53']);
  assert.deepEqual(estimateText(forecast([ready({state:'accepted'})]).goal,now),['任务已全部完成']);
});
