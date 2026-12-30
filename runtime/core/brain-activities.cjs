// [AI-added] 2026-09-22 09:55: Explicit activity boundaries never estimate model tokens.
'use strict';
const {id}=require('./storage.cjs');
function authorize(desktop,identity){desktop.assertBinding(identity);if(identity.role!=='brain')throw Error('Only brain can record activities');}
function start(desktop,identity,input,automatic=false){
 authorize(desktop,identity);const p=desktop.store.state.projects[identity.projectId];
 if(!['planning','troubleshooting','other'].includes(input.kind))throw Error('Invalid brain activity kind');
 if(typeof input.source!=='string'||!input.source.trim())throw Error('Activity source required');
 const activityId=input.activityId||id();require('./contracts.cjs').name(activityId);
 if(!automatic && /^auto-[a-f0-9]{40}(-[0-9]+)?$/.test(activityId))
   throw Error('Automatic activity ids are reserved for claim');
 const old=p.brainActivities?.[activityId];
 if(old){if(old.kind!==input.kind||old.source!==input.source||old.clientId!==identity.clientId)throw Error('Conflicting brain activity');return {activityId,duplicate:true};}
 // A blocked job may need the brain to reconcile its own unknown outcome.
 // This grants access to the existing alert only, never another work item.
 const recovery = input.kind==='troubleshooting' && !require('./work-gate.cjs').taskExecuting(p) &&
   !desktop.d.active.has(p.id) && !desktop.d.pendingSettlements.size && (
   Object.values(p.tasks).some(t=>['uncertain','blocked'].includes(t.state) && ((t.attention && input.source==='attention:'+t.attention.id) || (t.scopeAlert && input.source==='scope:'+t.scopeAlert.id))) ||
   Object.values(p.reviewStages||{}).some(b=>b.state==='blocked' && input.source==='stage:'+b.alertId));
 if (!recovery) desktop.d.work.assertPlanning(p.id);
 desktop.d.work.require(p.id);
 const b=p.bindings.brain,at=new Date().toISOString();
 desktop.store.change(s=>{const q=s.projects[p.id];q.brainActivities||={};q.brainActivities[activityId]={id:activityId,role:'brain',kind:input.kind,source:input.source,clientId:identity.clientId,startedAt:at,provider:b.wake?.provider||b.provider||'unknown',usageBinding:structuredClone(b.wake||{provider:b.provider||'unknown',threadId:b.sessionId})};desktop.store.event(s,'brain_activity_started',{projectId:p.id,activityId,kind:input.kind,source:input.source});});
 return {activityId};
}
function end(desktop,identity,input){
 authorize(desktop,identity);const a=desktop.store.state.projects[identity.projectId].brainActivities?.[input.activityId];
 if(!a||a.clientId!==identity.clientId)throw Error('Activity belongs to another binding');
 const usage=input.usage?require('./usage.cjs').normalize(input.usage):null;
 if(a.usage&&usage&&JSON.stringify(a.usage)!==JSON.stringify(usage))throw Error('Conflicting activity usage');
 if(a.settledAt&&(!usage||a.usage))return {ok:true,duplicate:true};
 desktop.store.change(s=>{const r=s.projects[identity.projectId].brainActivities[input.activityId];r.settledAt||=new Date().toISOString();r.settled=true;if(usage)r.usage=usage;desktop.store.event(s,'brain_activity_ended',{projectId:identity.projectId,activityId:r.id});});
 desktop.d.work.refresh();
 return {ok:true};
}
function autoId(identity,source,project,renew=false){
 const base='auto-'+require('./storage.cjs').sha(source+identity.clientId).slice(0,40);
 const all=project?.brainActivities || {};
 // A manual activity-end can finish a diagnostic session before the alert
 // is resolved. Preserve its usage window if claim needs to open another.
 for(let n=1;;n++) {
   const key=n===1 ? base : base+'-'+n;
   const old=all[key];
   if(!old || (!old.settled && !old.settledAt) || (!renew && !all[base+'-'+(n+1)]))return key;
 }
}
function autoStart(desktop,identity,kind,source){
 const p=desktop.store.state.projects[identity.projectId];
 return start(desktop,identity,{activityId:autoId(identity,source,p,true),kind,source},true);
}
function autoEnd(desktop,identity,source){
 const a=Object.values(desktop.store.state.projects[identity.projectId].brainActivities||{}).find(a=>a.source===source&&a.clientId===identity.clientId&&!a.settledAt);
 if(a)return end(desktop,identity,{activityId:a.id});
}
// Retire only the activities whose exact work item was invalidated. A manual
// activity (or an unrelated alert owned by the same brain) must keep its lock.
function finishSources(store, state, project, sources, reason, at = new Date().toISOString()) {
  for (const activity of Object.values(project.brainActivities || {})) {
    if (activity.settled || activity.settledAt || !sources.has(activity.source)) continue;
    const kind = activity.source.startsWith('planning:') ? 'planning' : 'troubleshooting';
    if (activity.kind !== kind) continue;
    activity.settled = true;
    activity.settledAt = at;
    store.event(state, 'brain_activity_ended', {projectId:project.id, activityId:activity.id, reason});
  }
}

function taskSources(tasks) {
  const sources = new Set();
  for (const task of tasks) {
    if (task.attention?.id) sources.add('attention:' + task.attention.id);
    if (task.scopeAlert?.id) sources.add('scope:' + task.scopeAlert.id);
  }
  return sources;
}

function records(p){const items=[...Object.values(p.tasks||{}).flatMap(t=>[...(t.priorAttempts||[]),...(t.uiAttempts||[]).filter(r=>r.claimedAt),...(t.attempts||[])].map(r=>({kind:'attempt',taskId:t.id,key:'attempt:'+r.id,record:r}))),...Object.values(p.brainActivities||{}).map(r=>({kind:'activity',key:'activity:'+r.id,record:r})),...Object.values(p.reviewStages||{}).flatMap(b=>[...(b.attemptHistory||[]),...(b.attempt?[b.attempt]:[])].map(r=>({kind:'stage',roundId:b.id,key:'stage:'+r.id,record:r})))];return [...new Map(items.map(item=>[item.key,item])).values()];}
module.exports={start,end,autoId,autoStart,autoEnd,records,finishSources,taskSources};
