'use strict';
const {id}=require('./storage.cjs');
// [AI-added] 2026-09-19: scope_attention only covers out-of-scope conflicts. Every other
// blocked/uncertain settlement used to leave the brain uninformed: no wake, no claimable
// job, only a dashboard alert. This gives those settlements the same push path.
function raise(d,projectId,taskId,message){
 d.store.change(s=>{
  const q=s.projects[projectId]?.tasks[taskId];
  if(!q||!['blocked','uncertain'].includes(q.state))return;
  const wake=!!s.projects[projectId].bindings?.brain?.wake;
  q.attention={id:id(),attemptId:q.attempts?.at(-1)?.id,message:typeof message==='string'?message.slice(0,2000):'任务需要大脑处理',kind:q.state,createdAt:new Date().toISOString(),wake};
  if(s.projects[projectId].bindings?.brain?.wake){s.projects[projectId].bindings.brain.armed=true;s.projects[projectId].bindings.brain.armedAt=new Date().toISOString();}
  d.store.event(s,'task_attention',{projectId,taskId,state:q.state,message:q.attention.message,wake});
 });
}
const blocked=t=>['blocked','uncertain'].includes(t.state);
const registeredReplacement=(p,t,r)=>r?.supersedes?.includes(t.id)&&p.reviewStages?.[r.roundId]?.reviewTaskIds.includes(r.id);
const remediation=(p,t)=>p&&registeredReplacement(p,t,p.tasks[t.attention?.remediationTaskId]);
const actionable=(t,p)=>blocked(t)&&t.attention&&(!t.attention.acknowledged||(!t.attention.waitReason&&!remediation(p,t)));
function reconcile(d,projectId){
 const p=d.store.state.projects[projectId];
 for(const t of Object.values(p.tasks))if(blocked(t)&&t.attention?.acknowledged&&!t.attention.waitReason&&!remediation(p,t)){
  // Older clients could acknowledge an unresolved block and then park forever.
  const previous=t.attention.id;
  raise(d,projectId,t.id,t.error||t.attention.message);
  d.store.change(s=>{s.projects[projectId].tasks[t.id].attention.reopenedFrom=previous;});
 }
}
function job(p){
 const t=Object.values(p.tasks).find(t=>actionable(t,p));
 return t?{kind:'task_attention',projectId:p.id,goalId:t.goalId,taskId:t.id,alertId:t.attention.id,role:'brain',cwd:p.workspace,
  artifactId:t.artifactId,blockKind:t.blockKind,resumePhase:t.resumePhase,
  prompt:'任务 '+t.id+' 处于 '+t.attention.kind+' 状态。'+t.attention.message+'。'+require('./brain-jobs.cjs').guidance(t.attention.id)+
    '恢复成功会结清原告警。仅在确需等待用户决定时执行 attention-ack --task '+t.id+' --alert-id '+t.attention.id+
    ' --wait-reason "具体冲突项"。保留该编号，收到决定后重新核对并续跑。禁止直接标记 accepted。'}:null;
}
function acknowledge(desktop,identity,input){
 if(identity.role!=='brain')throw Error('Only brain can acknowledge task attention');
 const t=desktop.store.state.projects[identity.projectId]?.tasks[input.taskId];
 if(t?.attention?.id!==input.alertId)throw Error('Stale task attention');
 const p=desktop.store.state.projects[identity.projectId];
 const replacement=Object.values(p.tasks).find(r=>registeredReplacement(p,t,r)&&!blocked(r));
 const waiting=blocked(t),reason=typeof input.waitReason==='string'?input.waitReason.trim():'';
 if(waiting&&!replacement&&(!reason||reason.length>2000))throw Error('任务仍然阻塞，不能只确认通知后挂起。请先实际处置；确需用户决定时提供 --wait-reason（1 至 2000 字），明确等待事项。');
 // Retry/assign may already have settled the alert; repeated acknowledgements stay idempotent.
 if(!t.attention.acknowledged||(waiting?(replacement?t.attention.remediationTaskId!==replacement.id:t.attention.waitReason!==reason):!t.attention.resolvedAt))desktop.store.change(s=>{
  const a=s.projects[identity.projectId].tasks[t.id].attention;
  a.acknowledged=true;a.acknowledgedAt=new Date().toISOString();
  if(waiting&&replacement){a.remediationTaskId=replacement.id;delete a.waitReason;}
  else if(waiting){a.waitReason=reason;delete a.remediationTaskId;}
  else{a.resolvedAt=new Date().toISOString();delete a.waitReason;delete a.remediationTaskId;}
  desktop.store.event(s,waiting?(replacement?'task_attention_remediation':'task_attention_deferred'):'task_attention_resolved',{projectId:identity.projectId,taskId:t.id,alertId:input.alertId,...(waiting?(replacement?{replacementTaskId:replacement.id}:{reason}):{})});
 });
 require('./brain-activities.cjs').autoEnd(desktop,identity,'attention:'+input.alertId);return {ok:true};
}
module.exports={raise,job,acknowledge,reconcile,actionable};
