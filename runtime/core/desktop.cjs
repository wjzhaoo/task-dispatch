'use strict';
const path = require('node:path');
const { id, sha, atomic, read, plainDirectory, desktopProjectId } = require('./storage.cjs');
// [AI-added] 2026-09-22 09:20: Durable receipt existence is checked before any replacement.
const fs = require('node:fs');
const { snapshot, manifest, difference, changes, reservedNames, loadSnapshot, ignored } = require('./snapshot.cjs');
const { parseResult } = require('./contracts.cjs');
const {workerId:validateWorkerId,bindingKey,capabilities:validateCapabilities,matches} = require('./bindings.cjs');
const attempts = require('./attempts.cjs');
const ui = require('./ui-review.cjs');
class Desktop {
  constructor(dispatcher) { this.d = dispatcher; this.store = dispatcher.store; dispatcher.desktop = this; }
  attach({ workspace, role, clientId, token, sessionId, workerId, capabilities, replaceClientId, recover, confirmedStopped, managedRebind, rebindInvitationId, joinInvitationId, connection }) {
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200)) throw Error('Invalid sessionId');
    if (!['brain', 'worker', 'reviewer', 'ui_reviewer'].includes(role)) throw Error('Role must be brain, worker, reviewer or ui_reviewer');
    // [AI-added] 2026-09-16 21:34
    if(recover!==undefined||confirmedStopped!==undefined){
      if(recover!==true||confirmedStopped!==true)throw Error('Recovery requires recover=true and confirmedStopped=true');
      // [AI-added] 2026-09-17 11:46
      if(!replaceClientId&&!managedRebind)throw Error('Recovery requires an existing binding and a different replacement client');
    }
    if (role !== 'worker' && workerId !== undefined) throw Error(role+' cannot have workerId');
    const key=bindingKey({role,workerId}), caps=validateCapabilities(capabilities);
    if (typeof clientId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(clientId)) throw Error('Invalid clientId');
    const dir = plainDirectory(workspace);
    let p = Object.values(this.store.state.projects).find(p => p.workspace === dir);
    if (joinInvitationId) {
      if (!p?.webSetup || require('./project-setup.cjs').joinId(p, key) !== joinInvitationId) throw Error('首次接入邀请无效，或目标成员已变化');
      if (p.bindings?.[key] && p.bindings[key].clientId !== clientId) throw Error('该成员已加入；首次邀请不能替换现有会话，请使用改绑邀请');
      if (replaceClientId || managedRebind) throw Error('首次接入邀请不能用于改绑');
    }
    if (!p) {
      const projectId = desktopProjectId(dir);
      this.d.addProject({ id: projectId, workspace: dir, mode: 'desktop' });
      p = this.store.state.projects[projectId];
    }
    if (p.archivedAt) throw Error('Project archived; restore it in the management console');
    // [AI-added] 2026-09-17 11:46
    let invitation;
    if(managedRebind){
      invitation=require('./rebind-invitations.cjs').authorize(this.store,{workspace:dir,invitationId:rebindInvitationId,role,workerId,recover,clientId});
      if(invitation.completed){recover=undefined;confirmedStopped=undefined;replaceClientId=undefined;}
      else if(replaceClientId!==invitation.invite.previousClientId)throw Error('Managed rebind invitation no longer matches the selected binding');
    }
    if(sessionId && Object.entries(p.bindings||{}).some(([k,b])=>k!==key&&(b.sessionId===sessionId||b.wake?.threadId===sessionId))) throw Error('Session already bound to another project role/worker');
    if(sessionId && Object.entries(p.handovers||{}).some(([k,b])=>k!==key&&b.sessionId===sessionId))throw Error('Session already waiting for another role/worker');
    // Neither an initial join nor a handover can reuse a designer's identity
    // for another role, regardless of the order in which the peers connect.
    for (const group of [p.bindings,p.handovers]) {
      for (const [other,b] of Object.entries(group||{})) {
        if (other!==key && (other==='ui_reviewer' || role==='ui_reviewer') &&
            (b.clientId===clientId || (typeof token==='string' && b.tokenHash===sha(token))))
          throw Error('UI reviewer requires its own client');
      }
    }
    const old = p.bindings?.[key];
    if(old && replaceClientId && old.clientId!==clientId) {
      if(old.clientId!==replaceClientId)throw Error('Binding changed during handover; inspect current owner');
      if((!sessionId && (!connection?.provider || require('./platforms.cjs').continuationMode(connection.provider)!=='wait')) || typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))throw Error('Handover requires a verified wake session or explicit wait provider and a new token');
      const next={previousClientId:old.clientId,clientId,tokenHash:sha(token),sessionId,capabilities:caps,...(connection?{connection}:{}),...(managedRebind?{invitationId:rebindInvitationId}:{})};
      // [AI-added] 2026-09-16 21:34
      if (recover) this.d.work.assertHandover(p.id);
      const pending=p.handovers?.[key],differentPending=pending&&JSON.stringify(pending)!==JSON.stringify(next);
      if(differentPending&&!recover)throw Error('Another session is already waiting for handover');
      if(!pending||differentPending)this.store.change(s=>{const q=s.projects[p.id];q.handovers||={};q.handovers[key]=next;this.store.event(s,'desktop_handover_requested',{projectId:p.id,binding:key,from:old.clientId,to:clientId,...(differentPending?{supersededClientId:pending.clientId}:{})});});
      if(managedRebind)require('./rebind-invitations.cjs').update(this.store,p.id,rebindInvitationId,'claimed',clientId);
      // [AI-added] 2026-09-16 21:34
      if(recover){
        const result=require('./handover.cjs').recoverBinding(this.d,p.id,key,next,differentPending?pending.clientId:undefined);
        return {projectId:p.id,role,clientId,...(role==='worker'?{workerId:validateWorkerId(workerId)}:{}),handoverPending:false,...result};
      }
      require('./handover.cjs').finish(this.d,p.id);
      const handoverPending=!!this.store.state.projects[p.id].handovers?.[key];
      return {projectId:p.id,role,clientId,...(role==='worker'?{workerId:validateWorkerId(workerId)}:{}),handoverPending,
        ...(handoverPending?{message:'正在交接：旧端须提交在途任务或解决原执行员恢复；服务在安全边界自动换绑。新端暂不执行，请保留本会话并执行 resume 等待交接和续接。'}:{})};
    }
    if(recover!==undefined||confirmedStopped!==undefined)throw Error('Brain recovery requires a different bound session/client');
    if (old) {
      if (old.clientId !== clientId || !token || old.tokenHash !== sha(token)) throw Error('Role already bound to another client; reuse its credential file');
      if (sessionId && old.sessionId !== sessionId) throw Error('Role belongs to another session');
      if (capabilities !== undefined && JSON.stringify(caps) !== JSON.stringify(old.capabilities || [])) throw Error('Capabilities changed; detach before replacing worker configuration');
      return { projectId: p.id, role, clientId, token, ...(role==='worker'?{workerId:validateWorkerId(workerId)}:{}) };
    }
    // Caller creates a random token before registering, so a lost response can safely retry.
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw Error('Expected random client token');
    this.store.change(s => {
      const q = s.projects[p.id]; q.bindings ||= {};
      if (role==='ui_reviewer') {
        if (q.webSetup && ui.mode(q)!=='independent') throw Error('请先在成员配置中启用独立 UI 审核员');
        q.uiReviewMode='independent';
      }
      q.bindings[key] = { clientId, tokenHash: sha(token), capabilities:caps, ...(sessionId ? {sessionId} : {}) };
      this.store.event(s, 'desktop_attached', { projectId: p.id, role, clientId });
    });
    return { projectId: p.id, role, clientId, token, ...(role==='worker'?{workerId:validateWorkerId(workerId)}:{}) };
  }
  authenticate(token, {allowPending = false} = {}) {
    if (!token) throw Error('Missing desktop token');
    const hash = sha(token);
    for (const p of Object.values(this.store.state.projects)) for (const [key, b] of Object.entries(p.bindings || {})) {
      if (b.tokenHash === hash) return { projectId:p.id,role:['brain','reviewer','ui_reviewer'].includes(key)?key:'worker',...(['brain','reviewer','ui_reviewer'].includes(key)?{}:{workerId:key==='worker'?'default':key.slice(7)}),clientId:b.clientId };
    }
    if (allowPending) for (const p of Object.values(this.store.state.projects)) for (const [key,b] of Object.entries(p.handovers || {})) {
      if (b.tokenHash === hash) return {projectId:p.id,role:['brain','reviewer','ui_reviewer'].includes(key)?key:'worker',...(['brain','reviewer','ui_reviewer'].includes(key)?{}:{workerId:key==='worker'?'default':key.slice(7)}),clientId:b.clientId,pending:true,tokenHash:hash};
    }
    throw Error('Invalid desktop token');
  }
  assertBinding(identity) {
    if (this.store.state.projects[identity.projectId]?.archivedAt) throw Error('Project archived; restore it in the management console');
    const b=this.store.state.projects[identity.projectId]?.bindings?.[bindingKey(identity)];
    if (!b || b.clientId!==identity.clientId) throw Error('Binding revoked; reconnect before working');
    require('./pre-review.cjs').touch(this.d,identity);
    return b;
  }
  detach(identity, target, targetRole) {
    this.assertBinding(identity);
    if(targetRole!==undefined&&!['reviewer','ui_reviewer'].includes(targetRole))throw Error('Only reviewer can be selected with --role');
    if(targetRole&&identity.role!=='brain')throw Error('Only brain can detach reviewer');
    if(targetRole&&target!==undefined)throw Error('Choose reviewer role or workerId, not both');
    const key=targetRole || (target ? bindingKey({role:'worker',workerId:target}) : bindingKey(identity));
    if (key!==bindingKey(identity) && identity.role!=='brain') throw Error('Only brain can detach another worker');
    const p=this.store.state.projects[identity.projectId];
    if(!p.bindings[key])throw Error('Binding not found');
    if(p.handovers?.[key])throw Error('Binding has pending handover; complete it before detach');
    this.d.work.assertHandover(p.id);
    const unfinished=require('./handover.cjs').pendingWork(this.store.state.projects[p.id],key);
    if(unfinished && key!=='reviewer' && key!=='ui_reviewer') throw Error('Binding has an unfinished attempt; submit or block it before detach');
    if(unfinished)this.d.work.require(p.id);
    this.store.transaction(()=>{
      if(unfinished && key==='reviewer')require('./pre-review.cjs').disconnect(this.d,p,p.bindings.reviewer.clientId);
      this.store.change(s=>{
        const q=s.projects[p.id];
        delete q.bindings[key];
        if (key==='ui_reviewer') {
          // A disconnection preserves the configured role and its pending work.
          ui.rearm(q,key,true);
        }
        this.store.event(s,'desktop_detached',{projectId:p.id,binding:key});
      });
    });
    this.d.work.refresh();
    return {detached:true,binding:key};
  }
  assign(identity, input) {
    this.assertBinding(identity);
    if(identity.role!=='brain')throw Error('Only brain can assign workers');
    const p=this.store.state.projects[identity.projectId],t=p.tasks[input.taskId];
    if(p.recovery)throw Error('Recovery already queued');
    if(t?.scopeRecovery)throw Error('Scope correction must return to original worker');
    const workerId=validateWorkerId(input.workerId);
    if(input.requiredCapability!==undefined)validateWorkerId(input.requiredCapability);
    if(!t||!['ready','blocked'].includes(t.state)||this.d.active.has(p.id))throw Error('Assignment requires ready or blocked task');
    if(input.retry && (t.state!=='blocked'||t.resumePhase!=='worker'))throw Error('Assignment retry requires a blocked implementation task');
    if(typeof input.reason!=='string'||!input.reason.trim())throw Error('Assignment reason required');
    if(input.updatePlan && t.attempts.length)throw Error('Plan adjustment requires an unstarted task');
    this.store.change(s=>{
      const q=s.projects[p.id].tasks[t.id],previousWorkerId=q.currentWorkerId;
      q.currentWorkerId=workerId;
      if(input.requiredCapability!==undefined)q.requiredCapability=input.requiredCapability;
      if(input.updatePlan){q.plannedWorkerId=workerId;q.plannedRequiredCapability=q.requiredCapability??null;}
      this.store.event(s,'worker_assigned',{projectId:p.id,taskId:t.id,previousWorkerId,workerId,requiredCapability:q.requiredCapability,updatePlan:!!input.updatePlan,reason:input.reason});
    });
    if(input.retry)this.d.retry(p.id,t.id,false);
    const current=this.store.state.projects[p.id];
    return {ok:true,workerId,plannedWorkerId:current.tasks[t.id].plannedWorkerId,currentWorkerId:workerId,waitingForWorker:!matches(current,current.tasks[t.id])};
  }
  taskBudget(identity,input) {
    this.assertBinding(identity);
    if(identity.role!=='brain')throw Error('Only brain can extend task budget');
    this.d.taskBudget(identity.projectId,input.taskId,input.additionalAttempts,input.reason);
    this.d.tick();return {ok:true,maxAttempts:this.store.state.projects[identity.projectId].tasks[input.taskId].maxAttempts};
  }
  // [AI-added] 2026-09-21 09:38: Brain credentials can settle workflow control-plane blocks without borrowing the administrator token.
  recoveryPreview(identity,input) { return require('./recovery.cjs').preview(this,identity,input); }
  recover(identity,input) { return require('./recovery.cjs').recover(this,identity,input); }
  retry(identity,input) {
    this.assertBinding(identity);
    if(identity.role!=='brain')throw Error('Only brain can retry tasks');
    if(typeof input.reason!=='string'||!input.reason.trim())throw Error('Retry reason required');
    const p=this.store.state.projects[identity.projectId], task=p.tasks[input.taskId];
    const worker=input.restartWorker===true || task?.blockKind==='review';
    this.d.retry(p.id,input.taskId,input.confirmedStopped===true,worker,input.reason.trim());
    this.d.tick();
    const current=this.store.state.projects[p.id].tasks[input.taskId];
    return {ok:true,state:current.state,nextRole:worker || task.resumePhase!=='brain' || !task.artifactId ? 'worker':'reviewer',
      previousArtifactId:task.artifactId,attemptId:current.attempts.find(a=>!a.settled)?.id};
  }
  reviseTask(identity,input) {
    this.assertBinding(identity);
    if(identity.role!=='brain')throw Error('Only brain can revise task contracts');
    this.d.reviseTask(identity.projectId,input.taskId,input.task,input.reason);
    const task=this.store.state.projects[identity.projectId].tasks[input.taskId];
    this.d.tick();return {ok:true,taskId:task.id,contractRevision:task.contractRevision};
  }
  resolveTask(identity,input) {
    this.assertBinding(identity);
    if(identity.role!=='brain')throw Error('Only brain can resolve replaced tasks');
    const result=this.d.resolveTask(identity.projectId,input.taskId,input.replacementTaskId,input.reason,'brain');
    this.d.tick();return result;
  }
  claim(identity, { dispatch = true } = {}) {
    // [AI-added] 2026-09-22 09:20: Never redeliver a run whose receipt is awaiting durable settlement.
    if(this.d.pendingSettlements.size)return null;
    this.assertBinding(identity);
    if (dispatch) this.d.tick();
    if(this.d.pendingSettlements.size)return null;
    const p = this.store.state.projects[identity.projectId];
    if (p.paused || p.completedAt || p.recovery || require('./startup.cjs').waiting(p)) return null;
    if(p.uiJob) {
      const job=ui.claim(this,identity);
      return job ? require('./resume-wake.cjs').received(this.store,identity,job) : null;
    }
    if(identity.role==='brain' && require('./work-gate.cjs').taskExecuting(p))return null;
    const alert=identity.role==='brain'&&require('./brain-jobs.cjs').attention(p);
    const resumed = job => require('./resume-wake.cjs').received(this.store, identity, job);
    const batchJob=alert?null:require('./stage-review.cjs').claim(this,identity);if(batchJob)return resumed(batchJob);
    for (const t of Object.values(p.tasks)) {
      const r = t.attempts.at(-1);
      if (!r || r.settled || !r.delivery || r.role !== identity.role || !['running','reviewing'].includes(t.state)) continue;
      if (bindingKey(r) !== bindingKey(identity)) continue;
      if(r.scopeRecovery?.clientId && r.scopeRecovery.clientId!==identity.clientId)continue;
      if (r.claimedBy && r.claimedBy !== identity.clientId) throw Error('Attempt belongs to another client');
      if (!this.d.work.enter(p.id)) return null;
      const key = bindingKey(identity);
      if (!r.claimedBy || p.bindings[key].armed) this.store.change(s => {
        const q = s.projects[p.id], run = q.tasks[t.id].attempts.at(-1);
        if (!run.claimedBy) { run.claimedBy = identity.clientId; run.claimedAt = new Date().toISOString(); }
        if (q.bindings[key].armed) { q.bindings[key].armed = false; delete q.bindings[key].armedAt; }
      });
      const wakeHint = p.bindings[key].wake ? '\n\n此会话已启用自动唤醒。提交后按回执继续。parked:true 表示已登记待命，可以结束本回合。如果回执要求 park，实际调用并处理返回的 job。' : '';
      return resumed({ projectId: p.id, goalId: t.goalId, taskId: t.id, attemptId: r.id, role: r.role, workerId: r.workerId, artifactId: r.artifactId, cwd: r.delivery.cwd, prompt: this.d.deliveryPrompt(p,t,r) + wakeHint });
    }
    if(identity.role==='brain'){
      const current=this.store.state.projects[p.id];
      // [AI-added] 2026-09-14 22:53
      const withParkHint=job=>current.bindings?.brain?.wake
        ? {...job,prompt:job.prompt+'\n\n自动唤醒后续步骤：实际调用终端工具执行本待办要求的 '+(job.kind==='planning'?(current.goals?'stage-register（提交完整计划）、finish-goal（完成当前目标）或 closeout（记录具体阻塞）':'stage-register（提交完整计划）或 closeout（记录具体阻塞）'):'recovery-preview 和 recover，处置后核对 status.recovery')+'。按提交回执继续：nextAction:claim 时领取待办，parked:true 时结束本回合。回执未给出下一步或要求 park 时，用本端已有凭据实际执行 park，处理返回的 job。操作失败时报告具体原因。'}
        : job;
      // An uncertain task must be able to claim its own troubleshooting job.
      if(alert){
        if(!this.d.work.enter(p.id))return null;
        const prefix=alert.kind==='scope_attention'?'scope:':'attention:';
        require('./brain-activities.cjs').autoStart(this,identity,'troubleshooting',prefix+alert.alertId);
        return resumed(withParkHint(alert));
      }
      if(Object.values(current.tasks).some(t=>['running','reviewing','uncertain'].includes(t.state)))return null;
      const planning=require('./planning.cjs').job(current);
      if(planning){
        if(!this.d.work.enter(p.id))return null;
        require('./brain-activities.cjs').autoStart(this,identity,'planning','planning:'+planning.planningId);
        if(current.bindings.brain.armed)this.store.change(s=>{const b=s.projects[p.id].bindings.brain;b.armed=false;delete b.armedAt;});
        // [AI-added] 2026-09-14 22:53
        return resumed(withParkHint(planning));
      }
    }
    return null;
  }
  completion(identity) {
    this.assertBinding(identity);
    const p=this.store.state.projects[identity.projectId];
    return p.completedAt ? {completed:true,projectId:p.id,completedAt:p.completedAt,message:'项目已结束，全部已登记任务已通过或由已通过的替代任务解决。结束当前回合，不再调用 wait/park；新增工作由管理员 reopen-project 后再接入。'} : null;
  }
  status(identity, {compact = false} = {}) {
    this.assertBinding(identity);
    const p = this.store.state.projects[identity.projectId];
    return { projectId: p.id, workspace: p.workspace, role: identity.role, workerId:identity.workerId, paused: !!p.paused,
      completed: !!p.completedAt, turns: p.turns, projectAttempts:p.turns, maxTurns: p.maxTurns, projectBudgetEnabled:p.projectBudgetEnabled, budgetExhausted: attempts.projectExhausted(p),
      wakeEnabled: !!p.bindings?.[bindingKey(identity)]?.wake,
      dispatch:require('./maintenance.cjs').dispatchStatus(this.d,p.id),
      storageRecovery:this.d.settlementStatus(p.id),
      ...(identity.role==='brain' ? {recovery:require('./recovery.cjs').status(this.d,p)} : {}),
      ...(compact ? {compact:true,taskCount:Object.keys(p.tasks).length,
        reviewStages:{mode:'stage',rounds:Object.values(p.reviewStages||{}).filter(b=>!require('./stage-review.cjs').ended(b))
          .map(({id,stageId,state,error,goalId})=>({id,stageId,state,error,goalId}))}
      } : {
        usage:require('./usage.cjs').summary(this.store.state,p.id),
        reviewStages:require('./stage-review.cjs').summary(p)
      }),
      handoverPending:!!p.handovers?.[bindingKey(identity)],
      uiReview:ui.summary(p), staffing:p.staffing||null, executionMode:'serial-shared-workspace',
      ...(p.webSetup ? { brief: require('./goals.cjs').brief(p), peerSetupManagedBy: 'web', ...require('./goals.cjs').summary(p) } : {}),
      planning:p.planning || null,
      startup:require('./startup.cjs').status(p),
      workers:Object.entries(p.bindings||{}).filter(([k])=>!['brain','reviewer','ui_reviewer'].includes(k)).map(([key,b])=>({workerId:key==='worker'?'default':key.slice(7),sessionId:b.sessionId,capabilities:b.capabilities||[]})),
      reviewerOnline:require('./pre-review.cjs').online(this.d,p),
      connections:Object.entries(p.bindings||{}).map(([key,b])=>({binding:key,sessionId:b.sessionId,wakeEnabled:!!b.wake,provider:b.provider||null,continuationError:b.continuationError||null,armed:!!b.armed,armedAt:b.armedAt||null,wakeState:b.armed?'standby_authorized':b.wake?'not_parked':'unconfigured'})),
      boundRoles: Object.keys(p.bindings || {}),
      tasks: Object.values(p.tasks).filter(t => !compact || ['blocked','uncertain','running','reviewing'].includes(t.state) || t.scopeRecovery || (t.scopeAlert&&!t.scopeAlert.acknowledged) ||
        (t.attention&&!t.attention.acknowledged) || (['ready','review_ready'].includes(t.state) && attempts.exhausted(t))).map(t => ({ id: t.id, goalId: t.goalId, title: t.title, state: t.state, dependsOn: t.dependsOn || [], supersedes:t.supersedes||[],resolution:t.resolution||null,contractRevision:t.contractRevision,stageId:t.stageId,roundId:t.roundId,stageHeld:!!t.stageHeld,
        uiReviewRequired:ui.required(p,t),uiReview:t.uiReview,uiCancelled:t.uiCancelled,artifactId:t.artifactId,blockKind:t.blockKind,resumePhase:t.resumePhase,
        error: t.error || null, scopeReturns:t.scopeReturns||0,scopeRecoveryPaths:t.scopeRecovery?.targets.map(x=>x.path),scopeAlert:t.scopeAlert||null, attention:t.attention||null, plannedWorkerId:t.plannedWorkerId,currentWorkerId:t.currentWorkerId,plannedRequiredCapability:t.plannedRequiredCapability,attemptCounts:attempts.counts(t),maxAttempts:t.maxAttempts,budgetExhausted:attempts.exhausted(t),requiredCapability:t.requiredCapability,waitingForWorker:t.state==='ready'&&!matches(p,t) })) };
  }
  finishProject(identity) {
    this.assertBinding(identity);
    if (identity.role !== 'brain') throw Error('Only brain can finish a desktop project');
    const planningId=this.store.state.projects[identity.projectId].planning?.id;
    this.d.finishProject(identity.projectId);
    if(planningId)require('./brain-activities.cjs').autoEnd(this,identity,'planning:'+planningId);
    return this.completion(identity);
  }
  finishGoal(identity, input) { return require('./goals.cjs').finish(this, identity, input); }
  settlementStep(identity, task) {
    const step = this.nextStep(identity, task);
    const p = this.store.state.projects[identity.projectId], binding = p.bindings?.[bindingKey(identity)];
    if (ui.activeJob(p) && !ui.unavailable(p) && bindingKey(p.uiJob)===bindingKey(identity) && !p.paused) return {nextAction:'claim',nextInstruction:'请实际调用 claim 继续处理 UI 待办。'};
    if (binding?.clientId !== identity.clientId || !binding.wake || !binding.armed || binding.continuationError || this.d.pendingSettlements.size) return step;
    if (step.nextAction === 'attention') return { ...step, parked: true, nextInstruction: step.nextInstruction + ' 本会话已登记待命。' };
    if (!p.recovery && step.nextAction === 'park' && identity.role === 'brain' && require('./brain-jobs.cjs').next(p)) {
      return {nextAction:'claim',nextInstruction:'仍有大脑待办，实际调用 claim 继续处理。'};
    }
    if (step.nextAction === 'park') return { nextAction: 'standby', parked: true, nextInstruction: '本会话已登记待命，可以结束本回合。有新工作时服务会自动唤醒。' };
    return step;
  }
  nextStep(identity, task) {
    const p=this.store.state.projects[identity.projectId];
    // [AI-added] 2026-09-22 09:20: A saved receipt is not yet an accepted settlement.
    if(this.d.pendingSettlements.size)return {nextAction:'attention',nextInstruction:'回执结算遇到存储错误，服务已暂停派发并有界恢复；查看 status.storageRecovery，不要重新执行任务或创建新 attempt。'};
    if(p.completedAt)return {completed:true,nextAction:'stop',nextInstruction:'整个项目已结束，结束回合，不再 wait/park。'};
    const binding = p.bindings?.[bindingKey(identity)];
    if(p.paused && !binding?.wake && binding?.provider && require('./platforms.cjs').continuationMode(binding.provider)==='wait') return {...require('./wait-policy.cjs').step(),paused:true};
    if(!p.paused && identity.role!=='brain' && ['blocked','uncertain'].includes(task?.state) && (task.attention || task.scopeAlert)) {
      const message='阻塞已交给大脑处理。保留本端待命，等待新的正式派发，不自行重试。';
      if(binding?.wake)return {nextAction:'attention',nextInstruction:message};
      const step=require('./wait-policy.cjs').step();
      return {...step,nextInstruction:message+step.nextInstruction};
    }
    if(p.paused || ['blocked','uncertain'].includes(task?.state) || (['ready','review_ready'].includes(task?.state) && attempts.exhausted(task)))return {nextAction:'attention',nextInstruction:'项目暂停、任务阻塞或尝试额度耗尽。报告实际原因，不声称已完成，不循环重试。'};
    if(identity.role==='brain' && p.planning?.state==='pending')return {nextAction:'claim',nextInstruction:p.goals?'实际调用 claim 领取当前目标的规划或收尾；达到验收要求后 finish-goal --goal <当前目标 ID> --summary <验收摘要>，不要结束整个项目。':'实际调用 claim 领取阶段收尾待办并处理；全部任务已通过则按已有授权调用管理端结束项目，不能虚构下一任务。'};
    if(p.bindings?.[bindingKey(identity)]?.wake)return {nextAction:'park',nextInstruction:'实际调用 park。返回 job 继续处理；只有 parked:true 或 completed:true 才结束回合。不要 wait，不把 submit 成功当作已挂起。'};
    return require('./wait-policy.cjs').step();
  }
  // [AI-added] 2026-09-22 09:20: Advisory read only; submission always validates the current tree again.
  preflight(identity,{taskId,attemptId}){
    const p=this.store.state.projects[identity.projectId],t=p?.tasks[taskId],r=t?.attempts.at(-1);
    if(p?.archivedAt||p?.bindings?.[bindingKey(identity)]?.clientId!==identity.clientId||!r||r.id!==attemptId||r.settled||r.role!==identity.role||bindingKey(r)!==bindingKey(identity)||r.claimedBy!==identity.clientId)throw Error('Preflight identity or active attempt mismatch');
    this.d.work.require(p.id);
    const before=r.role==='worker'?loadSnapshot(this.d.artifacts,r.baselineId).files:r.delivery.reviewManifest;
    const after=manifest(r.role==='worker'?p.workspace:r.delivery.cwd,r.role==='worker'?r.snapshotPolicy:r.reviewPolicy);
    const changed=changes(before,after).filter(c=>!ignored(c.path,r.role==='worker'?r.snapshotPolicy:r.reviewPolicy));
    const same=(a,b)=>JSON.stringify(a??null)===JSON.stringify(b??null);
    const outside=r.role==='worker'?changed.filter(c=>{
      const target=r.scopeRecovery?.targets.find(x=>x.path===c.path);
      if(target&&same(after[c.path],target.expected))return false;
      return !require('./scope-recovery.cjs').writable(c.path,t.allowedPaths,t.id);
    }):changed;
    const unresolved=(r.scopeRecovery?.targets||[]).filter(x=>!ignored(x.path,r.snapshotPolicy)&&!same(after[x.path],x.expected)).map(x=>x.path);
    const reserved=reservedNames(after);
    return {ok:!outside.length&&!unresolved.length&&!reserved.length,taskId,attemptId,advisory:true,changes:changed.slice(0,100),outOfScope:outside.slice(0,100),unresolvedRecovery:unresolved.slice(0,100),reservedNames:reserved.slice(0,100),counts:{changes:changed.length,outOfScope:outside.length,unresolvedRecovery:unresolved.length,reservedNames:reserved.length},truncated:[changed,outside,unresolved,reserved].some(a=>a.length>100)};
  }
  submit(identity, { taskId, attemptId, result, usage }) {
    const auxiliary=ui.submit(this,identity,{taskId,attemptId,result,usage});
    if(auxiliary) return auxiliary;
    if(identity.role==='brain')throw Error('Use stage-submit for whole-stage final acceptance');
    const p = this.store.state.projects[identity.projectId], t = p.tasks[taskId];
    const r = t?.attempts.find(a => a.id === attemptId);
    if (!r || r.role !== identity.role || bindingKey(r)!==bindingKey(identity) || r.claimedBy !== identity.clientId) throw Error('Submission identity mismatch');
    const text = JSON.stringify(result), hash = sha(text);
    if (r.settled) {
      if (r.submissionHash === hash) {
        if (usage && JSON.stringify(require('./usage.cjs').normalize(usage)) !== JSON.stringify(r.usage)) throw Error('Conflicting duplicate usage');
        return { ok: true, duplicate: true, state: t.state, ...this.settlementStep(identity,t) };
      }
      throw Error('Attempt already settled or conflicting duplicate');
    }
    if (r !== t.attempts.at(-1)) throw Error('Stale attempt');
    ui.validate(p,r,result);
    parseResult(text, { ...identity, taskId, attemptId, artifactId: r.artifactId });
    // [AI-added] 2026-09-22 09:20: A retry reuses the original receipt and original candidate.
    this.d.work.require(p.id);
    const receiptFile=this.d.receiptPath(r.id),normalizedUsage=require('./usage.cjs').normalize(usage);
    let receipt;
    if(fs.existsSync(receiptFile)){
      receipt=read(receiptFile);
      if(receipt.text!==text||JSON.stringify(receipt.usage??null)!==JSON.stringify(normalizedUsage))throw Error('Conflicting durable receipt');
    }else{
      receipt={attemptId,role:r.role,text,usage:normalizedUsage};
      if(r.role==='worker')receipt.artifactId=this.d.createSnapshot(p.workspace,r.snapshotPolicy).id;
      else {receipt.reviewChanges=changes(r.delivery.reviewManifest,manifest(r.delivery.cwd,r.reviewPolicy));}
      atomic(receiptFile,receipt);
    }
    if(!this.d.pendingSettlements.has(r.id))this.d.settle(p.id,t.id,r.id,receipt);
    this.d.tick();
    const current=this.store.state.projects[p.id].tasks[t.id];
    return { ok: !this.d.pendingSettlements.has(r.id),receiptPersisted:true,settlementPending:this.d.pendingSettlements.has(r.id),state: current.state, ...this.settlementStep(identity,current) };
  }
  assertPlanner(identity) {
    if (identity.role !== 'brain') throw Error('Only brain can create tasks');
    this.assertBinding(identity);
    require('./startup.cjs').assertStarted(this.store.state.projects[identity.projectId]);
  }
  plan(identity, task) {
    this.assertPlanner(identity);
    const item = this.#planEntry(identity, task);
    if (item.duplicate) return { ok: true, duplicate: true };
    return this.planned();
  }
  planMany(identity, tasks) {
    this.assertPlanner(identity);
    if (!Array.isArray(tasks) || !tasks.length) throw Error('tasks must be a non-empty array');
    const ids = tasks.map(task => require('./contracts.cjs').name(task?.id));
    if (new Set(ids).size !== ids.length) throw Error('Duplicate task id in batch');
    // Hold the gate across validation, the single durable write and any rollback.
    const items = this.d.work.run(identity.projectId, () =>
      this.store.transaction(() => tasks.map(task => this.#planEntry(identity, task))));
    const created = items.filter(item => !item.duplicate).length;
    return { ...(created ? this.planned() : {ok:true,duplicate:true}), created, items };
  }
  planned() {
    this.d.tick();
    return { ok:true, queued:true, dispatch:require('./maintenance.cjs').dispatchStatus(this.d),
      message:'任务已登记到草案；由大脑 stage-register 提交完整阶段计划后才会派发。' };
  }
  #planEntry(identity, task) {
    const id = require('./contracts.cjs').name(task?.id);
    const old = this.store.state.projects[identity.projectId].tasks[id];
    if (old) {
      const p = this.store.state.projects[identity.projectId];
      if (p.goals && old.goalId !== require('./goals.cjs').taskGoal(p, task.goalId)) throw Error('任务编号已用于其他目标，请使用当前目标前缀的新编号');
      for (const k of ['title','instructions','acceptance','allowedPaths']) if (JSON.stringify(old[k]) !== JSON.stringify(task[k])) throw Error('Conflicting task id');
      if (ui.enabled(p) && !!old.uiReviewRequired!==!!task.uiReviewRequired) throw Error('Conflicting UI review flag');
      if (JSON.stringify(old.dependsOn) !== JSON.stringify(task.dependsOn || [])) throw Error('Conflicting dependencies');
      if (JSON.stringify(old.supersedes||[]) !== JSON.stringify(task.supersedes||[]) || (old.supersedeReason||null)!==(task.supersedeReason||null)) throw Error('Conflicting replacement relationship');
      if (old.plannedWorkerId !== (task.workerId||'default') || old.plannedRequiredCapability !== (task.requiredCapability??null)) throw Error('Conflicting worker assignment');
      const declared = require('./constraints.cjs').declarations(task);
      if (old.taskLogPath !== declared.taskLogPath || JSON.stringify(old.userConstraints) !== JSON.stringify(declared.userConstraints)) throw Error('Conflicting task constraint source or log path');
      if (old.validationProfile !== task.validationProfile) throw Error('Conflicting validation profile');
      return { id, duplicate:true };
    }
    const staffing=this.store.state.projects[identity.projectId].staffing;
    if(staffing) {
      const selected=staffing.workers.find(w=>w.workerId===(task.workerId||'default'));
      if(!selected || task.requiredCapability!==selected.capability)throw Error('Task must name an assessed workerId and its requiredCapability');
    }
    this.d.addTask(identity.projectId, task);
    return { id, duplicate:false };
  }
  closeout(identity,input) { return require('./planning.cjs').closeout(this,identity,input); }
  staff(identity,input) {
    this.assertBinding(identity);
    if(identity.role!=='brain')throw Error('Only brain can assess staffing');
    const p = this.store.state.projects[identity.projectId];
    if (p.goals) return {...require('./project-setup.cjs').configureTeam(this, p.id, input.staffing?.workers), missingWorkerIds:[]};
    const staffing=require('./bindings.cjs').staffing(input.staffing);
    const missingWorkerIds = [];
    for (const worker of staffing.workers) {
      const binding = p.bindings?.[bindingKey({role:'worker',workerId:worker.workerId})];
      if (!binding) missingWorkerIds.push(worker.workerId);
      else if (!require('./bindings.cjs').supports(binding,worker.capability)) throw Error('已有执行员能力不匹配，请先显式改绑');
    }
    const result = {ok:true,workspace:p.workspace,staffing,missingWorkerIds};
    if(JSON.stringify(p.staffing)===JSON.stringify(staffing))return {...result,duplicate:true};
    this.store.change(s=>{s.projects[identity.projectId].staffing=staffing;this.store.event(s,'staffing_assessed',{projectId:identity.projectId,...staffing});});
    return result;
  }
  progress(identity, v) {
    const r = this.store.state.projects[identity.projectId]?.tasks[v.taskId]?.attempts.at(-1);
    if (!r || r.id !== v.attemptId || r.role !== identity.role || r.claimedBy !== identity.clientId || r.settled) throw Error('Progress requires current claimed attempt');
    if (!Number.isSafeInteger(v.sequence) || v.sequence < 1 || !['reading','implementing','testing','preparing-report','blocked'].includes(v.stage) || typeof v.summary !== 'string' || !v.summary.trim() || v.summary.length > 1000) throw Error('Invalid progress');
    if (r.progress && v.sequence <= r.progress.sequence) {
      if (v.sequence === r.progress.sequence && v.stage === r.progress.stage && v.summary === r.progress.summary) return {ok:true,duplicate:true};
      throw Error('Stale/conflicting progress sequence');
    }
    this.store.change(s => { s.projects[identity.projectId].tasks[v.taskId].attempts.at(-1).progress = { sequence:v.sequence, stage:v.stage, summary:v.summary, at:new Date().toISOString() }; });
    return {ok:true};
  }
}
module.exports = { Desktop };
