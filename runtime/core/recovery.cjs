'use strict';

// Recovery belongs to the current brain and one claimed incident. Persist the
// intent separately, then publish the reset, registration and audit together.
const fs = require('node:fs');
const {id, sha, read, alive, StorageWriteError} = require('./storage.cjs');
const {name} = require('./contracts.cjs');
const {restoreStandby, matches, bindingKey} = require('./bindings.cjs');
const attempts = require('./attempts.cjs');
const constraints = require('./constraints.cjs');
const lifecycle = require('./lifecycle.cjs');
const stage = require('./stage-review.cjs');
const logs = require('./log-recovery.cjs');
const snapshot = require('./snapshot.cjs');
const online = (d,p) => require('./pre-review.cjs').online(d,p);
const unsettled = a => a && !a.settled;
const blocked = t => ['blocked','uncertain'].includes(t.state);
const digest = value => sha(JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item));

function authorize(desktop, identity) {
  desktop.assertBinding(identity);
  if (identity.role !== 'brain') throw Error('Only brain can recover a task');
  const p = desktop.store.state.projects[identity.projectId];
  require('./startup.cjs').assertStarted(p);
  return p;
}

function locate(p, identity, alertId) {
  name(alertId);
  const b = stage.active(p);
  if (!b || (p.goals && (b.goalId !== p.activeGoalId || !['active','blocked'].includes(p.goals[b.goalId]?.state))))
    throw Error('Recovery requires the current active goal and stage');
  if (b.state === 'reviewing' && b.attempt.id === alertId && b.attempt.claimedBy === identity.clientId)
    return {b, source:'review:' + alertId};
  let source, task, deferred;
  for (const key of b.reviewTaskIds) {
    const t = p.tasks[key];
    if (!t || !blocked(t) || t.goalId !== b.goalId) continue;
    if (t.scopeAlert?.id === alertId && !t.scopeAlert.resolvedAt) {
      source = 'scope:' + alertId;
      deferred = t.scopeAlert.acknowledged && t.scopeAlert.attemptId;
    } else if (t.attention?.id === alertId && !t.attention.resolvedAt && !t.attention.remediationTaskId) {
      source = 'attention:' + alertId;
      deferred = t.attention.waitReason;
    } else continue;
    task = t;
    break;
  }
  if (!source && b.state === 'blocked' && b.alertId === alertId) source = 'stage:' + alertId;
  const alert = task && (source.startsWith('scope:') ? task.scopeAlert : task.attention);
  if (alert?.attemptId && alert.attemptId !== task.attempts.at(-1)?.id) throw Error('Stale task alert');
  const activity = source && p.brainActivities?.[require('./brain-activities.cjs').autoId(identity,source,p)];
  if (!activity || activity.clientId !== identity.clientId || activity.source !== source ||
      activity.kind !== 'troubleshooting' || (!deferred && (activity.settled || activity.settledAt)))
    throw Error('Claim the current alert with this brain before recovery');
  return {b, t:task, source};
}

function waiting(d, p, settling = p.recovery?.settling) {
  if (p.paused) return '项目已暂停，等待原暂停解除';
  if (d.stopping || d.storageBlocked || d.work.hostWrites) return '服务停止中、存储受限或宿主仍在写入';
  if (d.pendingSettlements.size) return '先完成已有回执的结算';
  if (d.active.has(p.id) || Object.values(p.tasks).some(t =>
    ['running','reviewing'].includes(t.state) || t.attempts.some(unsettled))) return '等待执行或验证完成';
  if (Object.keys(p.handovers || {}).length) return '等待会话交接完成';
  if (!settling && attempts.projectExhausted(p)) return '项目预算已耗尽';
  if (!settling && !online(d,p)) return '等待审核员上线';
  return null;
}

function ensureIdle(d, p, b, t) {
  if (p.archivedAt || p.completedAt) throw Error('Project is inactive');
  if (Object.values(p.tasks).some(other => other.state === 'uncertain' && other !== t))
    throw Error('Confirm the other uncertain execution first');
  if (Object.values(p.reviewStages).some(other => other !== b && unsettled(other.attempt)))
    throw Error('Another stage has an unsettled attempt');
  const run = t?.attempts.at(-1);
  for (const r of [run,b.attempt]) {
    if (r?.validationPid && alive(r.validationPid)) throw Error('Validation process is still running');
  }
  if (t && b.attempt) throw Error('Stage validation or review is in progress');
}

function describe(t) {
  const last = t.attempts.at(-1);
  return {taskId:t.id, state:t.state, revision:t.contractRevision, roundId:t.roundId,
    attemptId:last?.id, role:last?.role, artifactId:t.artifactId, held:!!t.stageHeld,
    title:t.title, instructions:t.instructions, acceptance:t.acceptance, taskLogPath:t.taskLogPath,
    allowedPaths:t.allowedPaths, dependsOn:t.dependsOn, workerId:t.currentWorkerId,
    revisions:t.instructionHistory?.map(({contractRevision,reason,allowedPaths})=>({contractRevision,reason,allowedPaths})),
    attempts:attempts.counts(t), maxAttempts:t.maxAttempts, blockKind:t.blockKind,
    resumePhase:t.resumePhase, error:t.error, constraintDecisions:t.constraintDecisions,
    attentionId:t.attention?.id, scopeAlertId:t.scopeAlert?.id, resetId:t.lastResetId};
}

function assertTarget(input, view) {
  for (const key of ['projectId','goalId','roundId','stageId','taskId','contractHash']) {
    if (input[key] !== undefined && input[key] !== view[key]) throw Error('Recovery target mismatch: ' + key);
  }
}

function inspect(desktop, identity, alertId) {
  const p = authorize(desktop,identity), d = desktop.d;
  const {b,t,source} = locate(p,identity,alertId);
  ensureIdle(d,p,b,t);
  const inspection = {};
  let files;
  if (t?.scopeRecovery) {
    // A rejected worker submission must go through the original restricted
    // correction path. Its unauthorized diff is never a new baseline.
    stage.assertContracts(p,b);
    files = snapshot.manifest(p.workspace,b.snapshotPolicy);
    const original = p.bindings[bindingKey({role:'worker',workerId:t.scopeRecovery.workerId})];
    if (t.scopeRecovery.clientId && original?.clientId !== t.scopeRecovery.clientId)
      throw Error('Restore the original scope correction worker before retry');
  } else files = stage.provenance(d,p,b,inspection);
  const delta = inspection.delta;
  const durable = !!b.attempt && fs.existsSync(d.receiptPath(b.attempt.id));
  const review = t?.attempts.at(-1);
  const reviewReceiptId = t?.reviewDrift && review?.reviewDriftHash &&
    review.role === 'reviewer' && review.artifactId === t.artifactId && !review.submissionHash &&
    fs.existsSync(d.receiptPath(review.id)) ? review.id : undefined;
  const modes = [];
  if (durable || reviewReceiptId) modes.push(delta ? 'approve-log' : 'settle');
  else if (delta) {
    if (!t || (t.artifactId && t.resumePhase === 'brain' && !t.blockKind && t.reviewDrift)) modes.push('approve-log');
    else modes.push('retry-worker');
  } else if (t) {
    if (t.blockKind === 'environment' && t.resumePhase === 'brain' && t.artifactId) modes.push('retry-review');
    modes.push('retry-worker');
  } else if (b.state === 'blocked' && !b.attempt?.claimedBy) modes.push('resume-stage');
  const taskId = t?.id || b.reviewTaskIds[0];
  const rebuildTasks = lifecycle.descendants(p,taskId,{currentOnly:true});
  const sameGoal = rebuildTasks.every(key => p.tasks[key]?.goalId === b.goalId);
  if (sameGoal && !delta && !durable && !reviewReceiptId && !b.attempt?.claimedBy &&
      !rebuildTasks.some(key => p.tasks[key].scopeRecovery) && modes.length) modes.push('rebuild');
  if (!modes.length) throw Error('No recoverable change for this stage review');
  if (t && !t.scopeRecovery && modes.includes('rebuild') &&
      !t.allowedPaths.some(file=>require('./scope-recovery.cjs').writable(file,t.allowedPaths,t.id)))
    modes.splice(0,modes.length,'rebuild');
  const impacted = modes.includes('rebuild') ? rebuildTasks : (t ? [t.id] : b.reviewTaskIds);
  const tasks = impacted.map(key => describe(p.tasks[key]));
  // A review already in progress has been charged. Verifying a log or
  // replaying a durable receipt must not require another budget slot.
  const settling = !!(durable || reviewReceiptId || (delta && b.state === 'reviewing'));
  const exhausted = b.reviewTaskIds.filter(key=>attempts.exhausted(p.tasks[key]));
  const requiresStopEvidence = t?.state === 'uncertain' || !!(b.attempt && !b.attempt.claimedBy && !durable);
  const spec = {projectId:p.id, goalId:b.goalId, source, alertId, stageId:b.stageId, roundId:b.id,
    contractHash:b.contractHash, stageState:b.state, stageError:b.error, stageAttemptId:b.attempt?.id,
    objective:p.goals?.[b.goalId]?.objective || p.brief, milestone:b.milestone, acceptance:b.acceptance,
    taskId:t?.id, modes, tasks, userConstraints:constraints.rules(p,b.goalId), requiresStopEvidence,
    logChange:delta, settling, exhausted, durableReceipt:durable, reviewReceiptId, reviewTaskIds:b.reviewTaskIds, workspaceHash:snapshot.monitoredHash(files)};
  return {...spec,previewId:digest(spec), recommendedMode:modes[0],
    affectedTasks:t ? [t.id] : b.reviewTaskIds, rebuildTasks:modes.includes('rebuild') ? rebuildTasks : undefined,
    events:delta ? logs.evidenceEvents(desktop.store,p,b) : undefined,
    waitingFor:waiting(d,p,settling) || (!settling && exhausted.length ? '任务额度已耗尽 '+exhausted.join(', ') : null)};
}

function preview(desktop,identity,input) {
  const p = authorize(desktop,identity);
  if (p.recovery) throw Error('Recovery already queued. Read status before changing it');
  return desktop.d.work.run(p.id,()=>{
    const view = inspect(desktop,identity,input.alertId);
    assertTarget(input,view);
    return view;
  });
}

function validate(view, request) {
  if (view.previewId !== request.previewId) throw Error('Stale recovery preview. Inspect the alert again');
  if (!view.modes.includes(request.mode)) throw Error('Recovery mode is not available for this incident');
  if (!view.settling && view.exhausted.length)
    throw Error('Task budget exhausted. Check task-budget before recovery: '+view.exhausted.join(', '));
  if (request.mode !== 'rebuild' && request.revisions !== undefined)
    throw Error('Contract revisions require rebuild');
  if (view.requiresStopEvidence) {
    if (request.confirmedStopped !== true) throw Error('Confirm old processes have stopped before recovery');
    constraints.note(request.stopEvidence,'Stop evidence');
  }
  if (request.mode === 'retry-review') constraints.note(request.environmentEvidence,'Restored review environment evidence');
  if (view.logChange) logs.validateEvidence(view.logChange,view.events,request);
  else if (request.logPath || request.logEvidence || request.eventId) throw Error('No matching task log change');
  if (request.mode === 'rebuild') {
    if (!Array.isArray(request.revisions) || !request.revisions.length)
      throw Error('Rebuild requires a concrete change to the frozen contract');
    if (view.tasks.some(t => view.reviewTaskIds.includes(t.taskId) && t.attempts.total + 3 > t.maxAttempts))
      throw Error('Insufficient member budget for rebuild');
  }
}

// A submitted preliminary verdict can be blocked solely by workspace drift.
// Reuse its durable receipt and the original immutable review copy. Never
// synthesize a pass or issue another reviewer attempt to settle that receipt.
function replayReview(d, p, task, runId) {
  const run = task.attempts.at(-1);
  const receipt = read(d.receiptPath(runId));
  if (run.id !== runId || receipt.attemptId !== runId || sha(JSON.stringify(receipt)) !== run.reviewDriftHash ||
      !run.delivery?.reviewManifest ||
      snapshot.difference(run.delivery.reviewManifest,snapshot.manifest(run.delivery.cwd,run.reviewPolicy)).length)
    throw Error('Preliminary review input changed before settlement');
  require('./brain-activities.cjs').finishSources(d.store,d.store.state,p,
    new Set(['attention:'+task.attention.id]),'receipt_settled');
  Object.assign(task.attention,{acknowledged:true,resolvedAt:new Date().toISOString()});
  delete task.attention.waitReason;
  run.settled = false;
  delete run.outcome;
  delete run.settledAt;
  if (!d.settle(p.id,task.id,runId,receipt)) throw Error('Original preliminary receipt could not be settled');
}

function apply(desktop, identity, p, record, view) {
  const {d,store} = desktop, {mode,request,reason,roundId,taskId} = record;
  const b = p.reviewStages[roundId];
  if (view.logChange) logs.approve(store,p,view.logChange,request,identity);
  if (view.reviewReceiptId) {
    replayReview(d,p,p.tasks[taskId],view.reviewReceiptId);
    record.settledAttemptId = view.reviewReceiptId;
  } else if (view.durableReceipt) {
    stage.settle(d,p.id,b.id,read(d.receiptPath(b.attempt.id)));
    require('./brain-activities.cjs').finishSources(store,store.state,p,new Set([view.source]),'receipt_settled');
    record.settledAttemptId = b.attempt.id;
  } else if (mode === 'rebuild') {
    const changes = constraints.prepare(p,record);
    lifecycle.rebuild(d,p,record);
    constraints.revise(d,p,changes,reason);
    const next = stage.register(desktop,identity,{
      stageId:'recovery-' + record.id, roundId:'retry-' + record.id,
      goalId:b.goalId, milestone:b.milestone, acceptance:b.acceptance,
      members:b.reviewTaskIds.map(key=>({taskId:key}))
    });
    record.newRoundId = next.roundId;
    const registered = p.reviewStages[next.roundId];
    if (snapshot.loadSnapshot(d.artifacts,registered.baselineId).monitoredHash !== view.workspaceHash)
      throw Error('Workspace changed during rebuild');
    registered.recoveredFrom = b.id;
    for (const taskId of registered.reviewTaskIds) {
      const key = bindingKey({role:'worker',workerId:p.tasks[taskId].currentWorkerId});
      restoreStandby(p,key,p.bindings[key]?.clientId);
    }
    restoreStandby(p,'reviewer',p.bindings.reviewer?.clientId);
  } else if (view.taskId) {
    const worker = mode === 'retry-worker';
    if (!worker) d.assertReviewWorkspace(p,p.tasks[taskId],b.snapshotPolicy,'recover');
    d.retry(p.id,taskId,request.confirmedStopped === true,worker,reason);
    if (worker) p.tasks[taskId].recoveryGuidance = reason;
  } else if (b.state === 'blocked') {
    stage.resume(desktop,identity,{roundId,confirmedStopped:request.confirmedStopped});
  }
  // A claimed stage review stays with its original reviewer after log
  // verification. The brain must still submit the full review.
  restoreStandby(p,'brain',identity.clientId);
}

function archive(store,p,record,state,error) {
  record.state = state;
  record.finishedAt = new Date().toISOString();
  if (error) record.error = error;
  (p.recoveryHistory ||= []).push(record);
  delete p.recovery;
  store.event(store.state,'recovery_' + state,{projectId:p.id,goalId:record.goalId,
    recoveryId:record.id,alertId:record.alertId,taskId:record.taskId,mode:record.mode,
    roundId:record.newRoundId || record.roundId,reason:record.reason,error});
}

// The accepted intent survives a crash or temporary storage error. If the
// workspace or the owner changed, leave the original alert and contract intact.
function advance(d, projectId) {
  const {store,desktop} = d;
  const current = store.state.projects[projectId];
  if (!current?.recovery || !desktop || waiting(d,current)) return;
  const previous = d.recoveryErrors?.get(projectId);
  const failure = previous?.id === current.recovery.id ? previous : null;
  if (failure?.exhausted || failure?.nextAt > Date.now() || !d.work.enter(projectId)) return;
  try {
    store.change(s=>{
      const p = s.projects[projectId], record = p.recovery;
      const identity = {projectId,role:'brain',clientId:record.clientId};
      const view = inspect(desktop,identity,record.alertId);
      validate(view,record.request);
      assertTarget(record.target,view);
      const keys = record.mode === 'rebuild' ? view.rebuildTasks : view.affectedTasks;
      if (record.signature !== digest(record.request) || record.mode !== record.request.mode ||
          record.roundId !== view.roundId || record.goalId !== view.goalId ||
          record.taskId !== (view.taskId || view.affectedTasks[0]) || digest(keys) !== digest(record.affectedTasks))
        throw Error('Recovery record no longer matches the incident');
      apply(desktop,identity,p,record,view);
      archive(store,p,record,'applied');
    });
  } catch (error) {
    if (error instanceof StorageWriteError) {
      d.recoveryErrors ||= new Map();
      const retries = (failure?.retries ?? -1) + 1;
      d.recoveryErrors.set(projectId,{id:current.recovery.id,reason:error.message,retries,
        exhausted:!error.retryable || retries>=3,nextAt:Date.now()+1000});
      return;
    }
    store.change(s=>{
      const p = s.projects[projectId];
      archive(store,p,p.recovery,'failed',error.message);
      restoreStandby(p,'brain',p.bindings.brain?.clientId);
    });
  }
  d.recoveryErrors?.delete(projectId);
}

function status(d,p,record = p.recovery || p.recoveryHistory?.at(-1)) {
  if (!record || (p.goals && record.goalId !== p.activeGoalId)) return null;
  const roundId = record.newRoundId || record.roundId;
  const result = {recoveryId:record.id, mode:record.mode, state:record.state, alertId:record.alertId,
    reason:record.reason,previousRoundId:record.roundId,
    taskId:record.taskId, goalId:record.goalId, roundId, affectedTasks:record.affectedTasks};
  if (record.error) return {...result,error:record.error};
  if (record.state === 'queued') {
    const failure = d.recoveryErrors?.get(p.id);
    const storage = failure?.id === record.id ? failure : undefined;
    return {...result, storage, waitingFor:waiting(d,p) || storage?.reason ||
      d.work.reason(p.id) || '等待服务核对并应用恢复请求'};
  }
  if (record.settledAttemptId) return {...result,settledAttemptId:record.settledAttemptId};
  const round = p.reviewStages[roundId];
  result.stageState = round.state;
  if (round.attempt && !round.attempt.settled && round.attempt.delivery) {
    return {...result, nextRole:'brain',attemptId:round.attempt.id,artifactId:round.attempt.artifactId};
  }
  const tasks = round.reviewTaskIds.map(key=>p.tasks[key]).filter(t=>t.stageId === round.stageId);
  const current = tasks.map(t=>t.attempts.at(-1)).find(run=>unsettled(run) && run.delivery);
  if (current) return {...result,nextRole:current.role,attemptId:current.id,artifactId:current.artifactId};
  if (!stage.ended(round)) result.waitingFor = waiting(d,p) || round.error || tasks.find(blocked)?.error ||
    (Object.values(p.brainActivities || {}).some(a=>!a.settledAt && !a.settled) ? '仍有其他大脑活动' :
      tasks.some(t=>t.state === 'ready' && !matches(p,t)) ? '等待符合要求的执行员' : '等待调度或审核准备');
  return result;
}

function recover(desktop,identity,input) {
  const {d,store} = desktop, p = authorize(desktop,identity);
  const {alertId,previewId,mode} = input;
  name(alertId);
  const reason = constraints.note(input.reason,'Recovery reason');
  const request = {alertId,previewId,mode,reason};
  for (const key of ['confirmedStopped','stopEvidence','environmentEvidence','logPath','eventId','logEvidence','revisions'])
    if (input[key] !== undefined) request[key] = structuredClone(input[key]);
  const signature = digest(request);
  const prior = [p.recovery,...(p.recoveryHistory || []).slice().reverse()].find(r=>r &&
    (r.state !== 'failed' || r.signature === signature) && r.alertId === alertId && r.request.previewId === previewId);
  const response = (record,duplicate) => {
    const current = store.state.projects[p.id];
    const result = status(d,current,record);
    if (result.error) throw Error(result.error);
    // Wait platforms reserve "mode" for their connection protocol.
    const {mode:recoveryMode,...progress} = result;
    return {ok:true,duplicate,recoveryMode,...progress,...desktop.settlementStep(identity)};
  };
  if (prior) {
    assertTarget(input,prior.target);
    if (prior.signature !== signature || prior.clientId !== identity.clientId ||
        (p.goals && p.activeGoalId !== prior.goalId)) throw Error('Conflicting recovery request');
    if (prior.state === 'queued') {
      // Explicit redelivery after a storage repair can retry the same intent,
      // without creating another reset id or replaying a successful request.
      if (d.recoveryErrors?.get(p.id)?.exhausted) d.recoveryErrors.delete(p.id);
      d.tick();
      const q = store.state.projects[p.id];
      return response(q.recovery || q.recoveryHistory.find(r=>r.id===prior.id),true);
    }
    return response(prior,true);
  }
  if (p.recovery) throw Error('Another recovery is queued');
  if (p.paused || d.stopping || d.storageBlocked || d.work.hostWrites || d.pendingSettlements.size ||
      d.active.has(p.id) || Object.keys(p.handovers || {}).length) throw Error(waiting(d,p));
  const recoveryId = id();
  d.work.run(p.id,()=>{
    const view = inspect(desktop,identity,alertId);
    assertTarget(input,view);
    if (!view.settling && attempts.projectExhausted(p)) throw Error('项目预算已耗尽');
    validate(view,request);
    const affectedTasks = mode === 'rebuild' ? view.rebuildTasks : view.affectedTasks;
    const target = {projectId:p.id,goalId:view.goalId,stageId:view.stageId,roundId:view.roundId,
      taskId:view.taskId,contractHash:view.contractHash};
    const record = {id:recoveryId,target,settling:view.settling,state:'queued',at:new Date().toISOString(),alertId,mode,reason,
      goalId:view.goalId,roundId:view.roundId,contractHash:view.contractHash,clientId:identity.clientId,
      taskId:view.taskId || view.affectedTasks[0],affectedTasks,request,signature};
    if (mode === 'rebuild') constraints.prepare(p,record);
    store.change(s=>{
      s.projects[p.id].recovery = record;
      store.event(s,'recovery_requested',{projectId:p.id,goalId:view.goalId,recoveryId,alertId,mode,
        taskId:record.taskId,roundId:view.roundId,contractHash:view.contractHash,reason,affectedTasks});
    });
  });
  d.tick();
  const q = store.state.projects[p.id];
  return response(q.recovery || q.recoveryHistory.find(r=>r.id === recoveryId),false);
}

module.exports = {preview,recover,advance,status};
