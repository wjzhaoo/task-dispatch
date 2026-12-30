'use strict';
const { bindingKey } = require('./bindings.cjs');
const { id } = require('./storage.cjs');
const {deliver:deliverNotice} = require('../../packages/session-wake/core/delivery.cjs');

// The dispatcher runs one attempt at a time in a shared workspace. Continue may also find a claimed planning job.
function owner(project) {
  if (project.recovery) return; // The saved intent advances on the next service tick.
  if (project.uiJob && require('./ui-review.cjs').unavailable(project)) return;
  if (project.uiJob?.claimedBy) return {key:bindingKey(project.uiJob),clientId:project.uiJob.claimedBy,workId:project.uiJob.id};
  for (const task of Object.values(project.tasks)) {
    const run = task.attempts.at(-1);
    if (run?.claimedBy && !run.settled && run.delivery && ['running', 'reviewing'].includes(task.state)) {
      return { key: bindingKey(run), clientId: run.claimedBy, workId: run.id };
    }
  }
  const stage = require('./stage-review.cjs').active(project);
  if (stage?.state === 'reviewing' && stage.attempt?.claimedBy && !stage.attempt.settled) {
    return { key: 'brain', clientId: stage.attempt.claimedBy, workId: stage.attempt.id };
  }
  const plan = project.planning, brain = project.bindings?.brain;
  const alert = require('./brain-jobs.cjs').attention(project) || require('./stage-review.cjs').job(project);
  if (alert?.alertId && brain) {
    const prefix = {task_attention:'attention:',stage_attention:'stage:',scope_attention:'scope:'}[alert.kind];
    const source = prefix + alert.alertId;
    const activity = project.brainActivities?.[require('./brain-activities.cjs').autoId(brain,source,project)];
    if (activity && !activity.settledAt && !activity.settled && activity.clientId === brain.clientId)
      return {key:'brain',clientId:brain.clientId,workId:alert.alertId};
  }
  if (plan?.state === 'pending' && brain && Object.values(project.brainActivities || {}).some(a =>
    a.clientId === brain.clientId && !a.settledAt && a.source === 'planning:' + plan.id)) {
    return { key: 'brain', clientId: brain.clientId, workId: plan.id };
  }
}

function schedule(project) {
  const job = owner(project);
  if (!job || project.completedAt || project.handovers?.[job.key]) return;
  const b = project.bindings?.[job.key];
  if (b?.clientId !== job.clientId || b.wake?.provider !== 'codex' || b.continuationError) return;
  const old = project.resumeWake;
  if (old?.workId === job.workId && old.clientId === job.clientId) return;
  project.resumeWake = { ...job, threadId: b.wake.threadId, marker: 'TASK-DISPATCH-RESUME:' + id(), status: 'pending' };
}

function received(store, identity, job) {
  const notice = store.state.projects[identity.projectId].resumeWake;
  if (notice && notice.clientId === identity.clientId && notice.key === bindingKey(identity) && notice.workId === (job.attemptId || job.planningId || job.alertId)) {
    store.change(s => { delete s.projects[identity.projectId].resumeWake; });
  }
  return job;
}

// An explicit project Continue authorizes a notification to the original owner, never a new attempt.
async function deliver(wake, projectId) {
  const store = wake.store, project = store.state.projects[projectId], notice = project.resumeWake;
  if (!notice) return;
  if (owner(project)?.workId !== notice.workId) {
    store.change(s => { delete s.projects[projectId].resumeWake; });
    return;
  }
  if (notice.status === 'sent') return;
  const current = () => {
    const p = store.state.projects[projectId], b = p?.bindings?.[notice.key];
    if (wake.stopped || wake.desktop.d.pendingSettlements.size || !p || p.paused || p.archivedAt || p.completedAt || p.handovers?.[notice.key] ||
        p.resumeWake?.marker !== notice.marker || b?.clientId !== notice.clientId || b.wake?.provider !== 'codex' ||
        b.wake.threadId !== notice.threadId || b.continuationError) return false;
    const job = owner(p);
    return job?.key === notice.key && job.clientId === notice.clientId && job.workId === notice.workId;
  };
  const update = patch => {
    if (!current() || store.state.projects[projectId].resumeWake.status === 'sent') return false;
    store.change(s => Object.assign(s.projects[projectId].resumeWake, patch));
  };
  if (!current()) return;
  try {
    await deliverNotice({
      adapter:wake.forProvider('codex'), binding:project.bindings[notice.key].wake,
      workspace:project.workspace, marker:notice.marker, current, update, allowBareMarker:true,
      notice:() => store.state.projects[projectId].resumeWake,
      readTimeoutMs:wake.readTimeoutMs, sendTimeoutMs:wake.sendTimeoutMs,
      message:`项目 ${projectId} 已在 Web 点击继续。使用本会话原凭据执行 resume，核对原工作编号 ${notice.workId}。检查已完成步骤、现有改动和后台进程，从中断处接续本次工作，按回执提交。`
    });
  } catch (error) {
    if (current()) update({error:error.message});
  }
}
module.exports = { schedule, deliver, received };
