'use strict';
const {id}=require('./storage.cjs');
// [AI-added] 2026-09-21 09:38: Resolved predecessors are terminal, while only accepted work opens a new closeout stage.
const {terminal}=require('./task-state.cjs');
const {bindingKey,restoreStandby}=require('./bindings.cjs');

// A durable project-level obligation, separate from immutable review candidates.
function reconcile(store, projectId) {
  const p=store.state.projects[projectId];
  if (!p || p.mode!=='desktop' || p.completedAt || p.archivedAt || p.recovery) return;
  if (p.goals && !p.activeGoalId) return;
  const covered=new Set((p.planningHistory||[]).flatMap(x=>x.acceptedTaskIds));
  const missing=Object.values(p.tasks).filter(t=>(!p.goals||t.goalId===p.activeGoalId)&&t.state==='accepted'&&!covered.has(t.id)&&!p.planning?.acceptedTaskIds.includes(t.id)).map(t=>t.id);
  // A reset invalidates its frozen stage. After Continue, the brain must register the existing tasks again.
  const resetTasks = !p.paused && p.startup?.state === 'started' && p.planning?.state !== 'blocked' && !require('./stage-review.cjs').active(p)
    ? Object.values(p.tasks).filter(t => t.lastResetId && !t.roundId && t.state === 'ready' && (!p.goals || t.goalId === p.activeGoalId))
    : [];
  const newResets = resetTasks.filter(t => !p.planning?.resetTaskIds?.includes(t.id));
  if (!missing.length && !newResets.length) return;
  store.change(s=>{
    const q=s.projects[projectId];
    q.planning ||= {id:id(),state:'pending',acceptedTaskIds:[],createdAt:new Date().toISOString(),...(q.goals?{goalId:q.activeGoalId}:{})};
    q.planning.acceptedTaskIds.push(...missing);
    if (newResets.length) {
      q.planning.resetTaskIds = resetTasks.map(t => t.id);
      const peers = new Set(['reviewer', ...resetTasks.map(t => bindingKey({ role: 'worker', workerId: t.currentWorkerId }))]);
      for (const key of peers) {
        const b = q.bindings?.[key];
        if (b?.armed === false && !q.handovers?.[key]) restoreStandby(q, key, b.clientId);
      }
    }
    restoreStandby(q, 'brain', q.bindings?.brain?.clientId);
    store.event(s,'planning_required',{projectId,planningId:q.planning.id,acceptedTaskIds:missing,...(newResets.length ? {resetTaskIds:q.planning.resetTaskIds} : {})});
  });
}
function job(p) {
  if (!p.planning || p.planning.state!=='pending') return null;
  const design = require('./ui-review.cjs').enabled(p) ? '界面及公共样式任务在 plan 设置 uiReviewRequired 为 true，写明受影响的界面、关键状态和取证路径。' : '';
  if (p.planning.resetTaskIds?.length) {
    const goal = require('./goals.cjs').current(p);
    if (p.goals && (!goal || p.planning.goalId !== goal.id)) return null;
    const taskIds = p.planning.resetTaskIds;
    return { kind: 'planning', projectId: p.id, planningId: p.planning.id, role: 'brain', cwd: p.workspace,
      ...(goal ? { goalId: goal.id, brief: { goalId: goal.id, title: goal.title, objective: goal.objective } } : {}),
      acceptedTaskIds: p.planning.acceptedTaskIds, needsAttention: !!p.planning.needsAttention, resetTaskIds: taskIds,
      prompt: `Web 已重置任务 ${taskIds.join('、')} 并继续项目。读取 status 中的现有任务定义及依赖，复用这些任务 ID，用新的 stageId 和 roundId 调用 stage-register 登记下一完整阶段。保留历史验收记录，核对先前的用户硬约束及例外授权。可恢复的故障自行处置。` };
  }
  if (p.goals) {
    const goal = require('./goals.cjs').current(p);
    if (!goal || p.planning.goalId !== goal.id) return null;
    const prefix = 'g' + goal.id.replace('goal-', '').slice(0, 8) + '-';
    return { kind: 'planning', projectId: p.id, goalId: goal.id, planningId: p.planning.id, role: 'brain', cwd: p.workspace,
      acceptedTaskIds: p.planning.acceptedTaskIds, needsAttention: !!p.planning.needsAttention, brief: { goalId: goal.id, title: goal.title, objective: goal.objective },
      prompt: `用户已明确授权当前目标开始，其他排队目标暂不处理。目标 ${goal.id}：${goal.title}\n目标与验收要求：\n${goal.objective}\n读取项目规则、status.staffing 和 reviewStages，复用已配置成员，不重复 staff、邀请或等待开始。任务和阶段编号须在项目内唯一，建议使用 ${prefix} 前缀；plan 与 stage-register 可传 goalId=${goal.id}，服务也会核对并自动关联当前目标。大脑负责规划、派发、故障恢复与整体终审，执行员实现、初审端独立初审。${design}plan 时用 userConstraints 保留用户明确要求的原文与出处，用 taskLogPath 标明当前任务的日志文件。自己划定的 allowedPaths 可按需修订。阶段有问题时追加关联修复任务并复审，不改旧契约。达到本目标全部验收要求且所有任务通过或明确解决后，实际执行 finish-goal --goal ${goal.id} --summary <验收摘要>，按回执继续；服务会处理下一个已授权目标。队列为空时待命，不调用 finish-project，不因空队列宣称验收完成。先自行恢复技术故障。仍无法推进时 closeout outcome=blocked 报告具体原因。` };
  }
  if (p.planning.kind === 'initial') return { kind: 'planning', projectId: p.id, planningId: p.planning.id, role: 'brain', cwd: p.workspace, acceptedTaskIds: [],
    brief: { title: p.title, objective: p.objective }, prompt: `任务：${p.title}\n${p.objective}\n使用 plan 与 stage-register 规划已授权的工作。${design}` };
  return {kind:'planning',projectId:p.id,planningId:p.planning.id,role:'brain',cwd:p.workspace,
    acceptedTaskIds:p.planning.acceptedTaskIds,needsAttention:!!p.planning.needsAttention,
    prompt:'阶段终审已结算。读取 status.reviewStages 的整体结论及 issues；未通过时必须追加新任务并在 stage-register.members[].repairKeys 关联所有问题，保持相同 stageId、milestone、acceptance，使用新 roundId。已通过可规划下一个完整功能阶段。plan 只登记草案；stage-register 提交完整计划并自动结清本待办。不能将原任务重置为 ready，也不能将小脑初审当最终通过。全部目标完成时调用 finish-project；无法推进用 closeout outcome=blocked 报告原因。不得因空队列宣称完成。'+design};

}
function closeout(desktop, identity, input) {
  desktop.assertBinding(identity);
  if(identity.role!=='brain')throw Error('Only brain can close out a stage');
  const p=desktop.store.state.projects[identity.projectId];
  const old=(p.planningHistory||[]).find(x=>x.id===input.planningId);
  const value={outcome:input.outcome,summary:input.summary,planEvidence:input.planEvidence,...(input.outcome==='planned'?{nextTaskIds:input.nextTaskIds}:{reason:input.reason})};
  if(old){if(JSON.stringify(old.resolution)!==JSON.stringify(value))throw Error('Conflicting closeout');require('./brain-activities.cjs').autoEnd(desktop,identity,'planning:'+input.planningId);return {ok:true,duplicate:true};}
  if(!p.planning||p.planning.id!==input.planningId)throw Error('Stale planning id');
  if(!['planned','blocked'].includes(input.outcome))throw Error('Expected planned or blocked; project completion requires finish-project');
  for(const k of ['summary','planEvidence',...(input.outcome==='blocked'?['reason']:[])])if(typeof input[k]!=='string'||!input[k].trim())throw Error(k+' required');
  if(input.outcome==='planned')throw Error('Use stage-register to submit a complete stage plan');
  desktop.store.change(s=>{
    const q=s.projects[p.id];q.planning.state='blocked';q.planning.resolution=value;
    restoreStandby(q, 'brain', identity.clientId);
    desktop.store.event(s,'planning_resolved',{projectId:p.id,planningId:input.planningId,...value});
  });
  require('./brain-activities.cjs').autoEnd(desktop,identity,'planning:'+input.planningId);
  desktop.d.tick();return {ok:true,outcome:input.outcome,...desktop.settlementStep(identity)};
}
module.exports={reconcile,job,closeout};
