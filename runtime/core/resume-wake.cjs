'use strict';
const path = require('node:path');
const { bindingKey } = require('./bindings.cjs');
const { id } = require('./storage.cjs');
const hostCall = require('./host-call.cjs');

// The dispatcher runs one attempt at a time in a shared workspace. Continue may also find a claimed planning job.
function owner(project) {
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
  if (notice && notice.clientId === identity.clientId && notice.key === bindingKey(identity) && notice.workId === (job.attemptId || job.planningId)) {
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
  const update = (status, error = null) => {
    if (current() && store.state.projects[projectId].resumeWake.status !== 'sent') {
      store.change(s => Object.assign(s.projects[projectId].resumeWake, { status, error }));
    }
  };
  if (!current()) return;
  const binding = project.bindings[notice.key].wake;
  let info, adapter;
  try { adapter = wake.forProvider('codex'); info = await hostCall.read(adapter, binding, wake.readTimeoutMs); }
  catch { return; }
  if (!current() || info.thread?.id !== binding.threadId || !info.thread.cwd || path.relative(project.workspace, info.thread.cwd) !== '') return;
  const found = (info.turns || []).some(turn => (turn.items || []).some(item =>
    item.type === 'userMessage' && (item.content || []).some(part => part.text?.includes(notice.marker))));
  if (found) { update('sent'); return; }
  if (store.state.projects[projectId].resumeWake.status !== 'pending' || info.thread.status?.type !== 'idle') return;
  update('sending');
  try {
    await wake.send(adapter, binding, `[${notice.marker}] 项目 ${projectId} 已在 Web 点击继续。使用本会话原凭据执行 resume，核对原工作编号 ${notice.workId}。检查已完成步骤、现有改动和后台进程，从中断处接续本次工作，按回执提交。`);
    update('sent');
  } catch (error) { update(error.safeToRetry ? 'pending' : 'uncertain', error.message); }
}
module.exports = { schedule, deliver, received };
