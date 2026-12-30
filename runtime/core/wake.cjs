'use strict';
const {bindingKey,restoreStandby}=require('./bindings.cjs');
const ui=require('./ui-review.cjs');

const sessionBinding = require('../../packages/session-wake/core/binding.cjs');
const {deliver, errorText, repairHost} = require('../../packages/session-wake/core/delivery.cjs');
const {assertRoleProvider}=require('./platforms.cjs');
// [AI-added] 2026-09-17 20:21: Isolate the wake runner from hung host API calls.
const hostCall=require('./host-call.cjs');
// [AI-added] 2026-09-14 22:06
const PLANNING_CLAIM_GRACE_MS=60_000;
// [AI-added] 2026-09-17 18:43: Bound automatic task reminders without equating delivery with claim.
const TASK_CLAIM_GRACE_MS=60_000;

// Map a wire marker back to the business object that owns its version 2 receipt.
// Resolve it again after asynchronous work, including each adapter's preflight.
function pendingNotice(p, marker, taskId) {
  if (!p || !marker) return;
  if (marker===ui.wakeMarker(p))
    return {key:bindingKey(p.uiJob),record:p.uiJob};
  if (marker.startsWith('TASK-DISPATCH-WAKE:')) {
    for (const task of taskId ? [p.tasks[taskId]] : Object.values(p.tasks)) {
      const run = task?.attempts.at(-1);
      if (!run?.delivery || run.claimedBy || run.settled) continue;
      const key = bindingKey(run);
      if (marker === 'TASK-DISPATCH-WAKE:' + run.id) return {key, record:run};
      const notice = run.wakeNotice;
      const field = notice?.manualReminder ? 'manualReminder' : 'reminder';
      if (notice?.status === 'sent' && notice[field]?.marker === marker) return {key, record:run, field};
    }
    return;
  }
  if (p.recovery) return;
  const selected = require('./brain-jobs.cjs').next(p);
  let record;
  if (marker.startsWith('TASK-DISPATCH-PLANNING:')) {
    if (selected && selected.kind !== 'planning') return;
    if (p.planning?.state === 'pending' && !p.planning.needsAttention &&
        marker === 'TASK-DISPATCH-PLANNING:' + p.planning.id &&
        !Object.values(p.tasks).some(t => ['running','reviewing','uncertain'].includes(t.state))) record = p.planning;
  } else if (marker.startsWith('TASK-DISPATCH-BATCH:')) {
    const job = selected?.kind?.startsWith('stage_') && selected;
    if (job && marker === 'TASK-DISPATCH-BATCH:' + (job.attemptId || job.alertId)) {
      const batch = p.reviewStages[job.roundId];
      if (job.kind !== 'stage_review' || !batch.attempt?.claimedBy) record = batch;
    }
  } else if (marker.startsWith('TASK-DISPATCH-SCOPE:')) {
    const job = selected?.kind === 'scope_attention' && selected;
    if (job && marker === 'TASK-DISPATCH-SCOPE:' + job.alertId) record = p.tasks[job.taskId].scopeAlert;
  } else if (marker.startsWith('TASK-DISPATCH-ATTENTION:')) {
    const job = selected?.kind === 'task_attention' && selected;
    if (job && marker === 'TASK-DISPATCH-ATTENTION:' + job.alertId) record = p.tasks[job.taskId].attention;
  }
  if (record && !require('./work-gate.cjs').taskExecuting(p)) return {key:'brain', record};
}

function readNotice(target, marker) {
  const root = target?.record.wakeNotice;
  if (target?.field) return root?.[target.field];
  if (marker.startsWith('TASK-DISPATCH-BATCH:') && root?.marker !== marker) return;
  return root;
}

function writeNotice(target, marker, change) {
  if (!target) return false;
  const {record, field} = target;
  const previous = readNotice(target, marker);
  if (previous?.status === 'sent') return false;
  const value = {...previous, marker, ...change};
  if (!field) {
    record.wakeNotice = value;
    return true;
  }
  if (!change.status && change.error) record.wakeNotice.error = change.error;
  if (change.status === 'sending') {
    value.attempts = (previous.attempts || 1) + 1;
    value.lastAttemptAt = change.at;
    delete value.at;
  }
  if (change.status === 'sent') {
    value.at = previous.at || previous.lastAttemptAt || change.at;
    Object.assign(record.wakeNotice, {claimStatus:'reminded', error:null});
  }
  record.wakeNotice[field] = value;
  return true;
}
// A fingerprint only includes work that just became deliverable. Delivery
// bookkeeping, history polling and progress updates must not wake the scanner.
function readyTargets(p) {
  if(!p || p.paused || p.completedAt || p.archivedAt || require('./startup.cjs').waiting(p))return '';
  const targets=[];
  function add(key,record,marker) {
    const b=p.bindings?.[key];
    if (!b?.wake || !b.armed || b.continuationError || !record || !marker) return;
    const notice=record.wakeNotice;
    if(notice?.marker===marker && ['sending','sent','uncertain'].includes(notice.status))return;
    targets.push([marker,b.clientId,b.wake.threadId]);
  }
  const uiMarker=ui.wakeMarker(p);
  if(uiMarker) add(bindingKey(p.uiJob),p.uiJob,uiMarker);
  for(const task of Object.values(p.tasks)){
    const run=task.attempts.at(-1);
    if (run?.delivery && !run.settled && !run.claimedBy)
      add(bindingKey(run),run,'TASK-DISPATCH-WAKE:'+run.id);
  }
  if(p.bindings?.brain?.armed && !p.recovery && !require('./work-gate.cjs').taskExecuting(p)) {
    const job=require('./brain-jobs.cjs').next(p);
    if(job?.kind==='scope_attention')add('brain',p.tasks[job.taskId].scopeAlert,'TASK-DISPATCH-SCOPE:'+job.alertId);
    else if(job?.kind==='task_attention')add('brain',p.tasks[job.taskId].attention,'TASK-DISPATCH-ATTENTION:'+job.alertId);
    else if(job?.kind==='stage_attention'||(job?.kind==='stage_review'&&!p.reviewStages[job.roundId].attempt.claimedBy))
      add('brain',p.reviewStages[job.roundId],'TASK-DISPATCH-BATCH:'+(job.attemptId||job.alertId));
    else if(p.planning?.state==='pending' && !p.planning.needsAttention)add('brain',p.planning,'TASK-DISPATCH-PLANNING:'+p.planning.id);
  }
  return targets.length ? JSON.stringify(targets) : '';
}

class Wake {
  constructor(desktop,adapter) { this.desktop=desktop;this.store=desktop.store;this.adapter=adapter;this.busy=null;this.stopped=false;this.next=0;this.readTimeoutMs=15000;this.sendTimeoutMs=30000;
    this.pending=new Set();
    if (desktop.d?.work) this.hostGate = new (require('./host-gate.cjs').HostGate)(this, desktop.d.work);
    // Persisted wake bindings are unverified until the first bounded host read after restart.
    // Waiting for that read must not turn a healthy collecting stage into a permanent block.
    if(desktop.d&&this.store.state?.projects)desktop.d.reviewerChecks = new Map(Object.values(this.store.state.projects)
      .filter(p=>p.bindings?.reviewer?.wake&&!require('./pre-review.cjs').online(desktop.d,p))
      .map(p=>[p.id,p.bindings.reviewer.clientId]));
  }
  forProvider(provider) {
    if (!provider) throw Error('Wake provider is required');
    if (!this.adapter.forProvider && provider !== 'codex') throw Error('Wake provider not connected: '+provider);
    const adapter = this.adapter.forProvider ? this.adapter.forProvider(provider) : this.adapter;
    return this.hostGate ? this.hostGate.wrap(adapter) : adapter;
  }
  canNotify(p, marker, expected, taskId) {
    if (this.stopped || !p || p.paused || p.archivedAt || p.completedAt) return false;
    if (this.desktop.d?.pendingSettlements?.size || this.desktop.d?.stopping) return false;
    const target = pendingNotice(p, marker, taskId);
    const b = target && p.bindings?.[target.key];
    return !!b?.armed && !b.continuationError && b.clientId === expected.clientId &&
      JSON.stringify(b.wake) === JSON.stringify(expected.wake);
  }
  send(adapter, binding, message, timeoutMs = this.sendTimeoutMs) {
    if (!binding.workspace) return hostCall.send(adapter, binding, message, timeoutMs);
    const marker = /^\[([^\]]+)\]/.exec(message)?.[1];
    const project = () => Object.values(this.store.state.projects).find(p => p.workspace === binding.workspace);
    const target = pendingNotice(project(), marker);
    const expected = {wake:binding, clientId:target && project().bindings?.[target.key]?.clientId};
    return hostCall.send(adapter, binding, message, timeoutMs, () => this.canNotify(project(), marker, expected));
  }
  async notify(p, b, marker, message, uncertainMessage, taskId) {
    if(!this.canNotify(this.store.state.projects[p.id],marker,b,taskId))return;
    const invoke=()=>this.deliverNotice(p,b,marker,message,uncertainMessage,taskId);
    const gate=this.desktop.d?.work;
    return gate ? gate.notify(p.id,invoke) : invoke();
  }
  async deliverNotice(p, b, marker, message, uncertainMessage, taskId) {
    const project = () => this.store.state.projects[p.id];
    const current = () => this.canNotify(project(), marker, b, taskId);
    if (!current()) return;
    const target = state => pendingNotice(state.projects[p.id], marker, taskId);
    const notice = () => readNotice(target(this.store.state), marker);
    const update = change => this.store.change(state => writeNotice(target(state), marker, change));
    const context = {projectId:p.id, ...(taskId ? {taskId} : {}), ...(target(this.store.state).field ? {reminder:true} : {})};
    const repair = marker.startsWith('TASK-DISPATCH-BATCH:') ? undefined :
      (adapter, error) => this.repair(adapter, error, context);
    let adapter;
    try {
      adapter = this.forProvider(b.wake.provider);
      await deliver({adapter, binding:b.wake, workspace:p.workspace, marker, message, notice, update, current,
        readTimeoutMs:this.readTimeoutMs, sendTimeoutMs:this.sendTimeoutMs,
        repair, retryAfterRepair:true, allowBareMarker:true, allowHistoryOnly:true, uncertainMessage});
    } catch (error) {
      if (!current()) return;
      const result = await repair?.(adapter, error);
      if (current()) update({error:errorText(error, result)});
    }
  }
  configuration({role,workspace,sessionId}, input) {
    const provider = assertRoleProvider(role, input.provider);
    return sessionBinding.configuration({workspace, sessionId}, {...input, provider});
  }
  candidate(identity, input) {
    const b = this.desktop.assertBinding(identity), p = this.store.state.projects[identity.projectId];
    const candidate = this.configuration({...identity,workspace:p.workspace,sessionId:b.sessionId}, input);
    if (b.wake && (b.wake.provider !== candidate.provider || b.wake.threadId !== candidate.threadId || b.wake.turnId !== candidate.turnId)) throw Error('Use rebind to replace the connected session');
    for (const project of Object.values(this.store.state.projects)) for (const [key,binding] of Object.entries(project.bindings || {})) if (binding.wake?.provider === candidate.provider && binding.wake.threadId === candidate.threadId && (project.id !== p.id || key !== bindingKey(identity))) throw Error('Desktop thread already bound to another project/role');
    if (b.wake?.model && b.wake.model !== candidate.model) throw Error('Use rebind to replace the configured model');
    return candidate;
  }
  async verify(candidate, workspace) {
    return sessionBinding.verify(this.forProvider(candidate.provider), candidate, workspace, this.readTimeoutMs);
  }
  apply(identity, input) {
    const candidate = this.candidate(identity, input), b = this.desktop.assertBinding(identity);
    if (JSON.stringify(b.wake) === JSON.stringify(candidate) && b.provider === candidate.provider && !b.continuationError && !b.uiOffline) return;
    this.store.change(s => {
      const q = s.projects[identity.projectId].bindings[bindingKey(identity)];
      q.provider = candidate.provider; q.sessionId = candidate.threadId; q.wake = candidate;
      delete q.continuationError;
      if (identity.role==='ui_reviewer' && q.uiOffline) {
        delete q.uiOffline;
        const project=s.projects[identity.projectId];
        if (project.uiJob) ui.rearm(project,bindingKey(project.uiJob));
        this.store.event(s,'ui_restored',{projectId:project.id,role:identity.role});
      }
    });
  }
  async bind(identity, input) {
    this.desktop.assertBinding(identity);
    const candidate = this.candidate(identity, input), p = this.store.state.projects[identity.projectId];
    await this.verify(candidate, p.workspace);
    if (this.stopped || this.desktop.d?.stopping) throw Error('Service stopping');
    this.apply(identity, candidate);
    return {ok:true};
  }
  park(identity, { dispatch = true } = {}) {
    const completed=this.desktop.completion(identity);if(completed)return completed;
    const b=this.store.state.projects[identity.projectId].bindings[bindingKey(identity)];
    if(!b.wake)throw Error('Wake is not configured');
    const job=this.desktop.claim(identity, {dispatch});
    if(job){
      if(job.kind==='planning')this.store.change(s=>{
        const q=s.projects[identity.projectId].planning;
        q.parkAttempts=(q.parkAttempts||0)+1;
        if(q.parkAttempts>=2&&!q.needsAttention){q.needsAttention=true;this.store.event(s,'planning_stalled',{projectId:identity.projectId,planningId:q.id});}
      });
      return {job,...(job.kind==='planning'?{parked:false,needsAttention:!!this.store.state.projects[identity.projectId].planning.needsAttention}:{})};
    }
    if (this.desktop.d.pendingSettlements.size) return {parked:false,...this.desktop.nextStep(identity)};
    const project = this.store.state.projects[identity.projectId];
    const parked = (b.armed && !b.continuationError && !project.paused) || this.store.change(s => restoreStandby(s.projects[identity.projectId], bindingKey(identity), identity.clientId));
    if (!parked) return {parked:false,nextAction:'attention',nextInstruction:'当前会话尚未就绪。核对原任务的领取状态、项目暂停状态和续接配置。'};
    return {parked:true,planningBlock:this.store.state.projects[identity.projectId].planning?.resolution||null,message:'End this model turn. The service will notify this thread when work arrives. Do not poll or call wait.'};
  }
  committed(state,previous) {
    if(this.stopped)return;
    for(const p of Object.values(state.projects)) {
      const ready=readyTargets(p);
      if(ready && ready!==readyTargets(previous?.projects[p.id]))this.pending.add(p.id);
    }
    this.schedule();
  }
  schedule() {
    if(this.stopped || this.busy || this.scheduled || !this.pending.size || this.desktop.d.pendingSettlements.size)return;
    this.scheduled=setImmediate(()=>{
      this.scheduled=null;
      if(this.stopped || this.busy || this.desktop.d.pendingSettlements.size)return;
      const targets=this.pending;this.pending=new Set();
      this.run(targets).catch(e=>{this.error=e.message;});
    });
  }
  tick() {
    if(this.stopped || this.busy || this.desktop.d.pendingSettlements.size)return;
    if(this.pending.size)this.schedule();
    if(Date.now()<this.next || this.scheduled)return;
    this.run().catch(e=>{this.error=e.message;}).finally(()=>{this.next=Date.now()+3000;});
  }
  run(targets) {
    if(this.stopped)return Promise.resolve();
    if(!this.busy) this.busy=this.scan(targets).finally(()=>{this.busy=null;this.schedule();});
    return this.busy;
  }
  // [AI-added] 2026-09-20: A restartable host failure (Qoder bridge not loaded, MiMo Desktop
  // closed) triggers the adapter's own rate-limited repair, which starts/restarts the app so the
  // plugin/re-discovery happens on startup. Returns structured retry evidence plus human-readable
  // operator text (also recorded as a wake_repair event); returns null when nothing applies.
  // The pending wake retries itself on the next tick.
  async repair(adapter, error, context) {
    let result;
    try { result = await repairHost(adapter, error, this.sendTimeoutMs); } catch { return {attempted:false,note:'宿主应用自动修复失败，请手动重启宿主应用'}; }
    if (!result || this.stopped) return null;
    this.store.change(s => this.store.event(s, 'wake_repair', { ...context, action: error.repairAction || (result.action === 'restart' ? 'restart' : 'launch'), attempted: !!result.attempted, outcome: result.action || result.reason, exe: result.exe || null, killed: result.killed ?? null }));
    if (result.attempted) return {attempted:true,note:`服务已自动${result.action === 'restart' ? '重启' : '启动'}宿主应用（${result.exe}），等待唤醒自动重试`};
    if (result.reason === 'rate-limited') return null;
    if (result.reason === 'session-active') return {attempted:false,note:'宿主应用无响应，但存在进行中的会话，服务不会强杀；请手动重启宿主应用'};
    if (result.reason === 'status-unknown') return {attempted:false,note:'宿主应用无响应且状态未知，服务不会强杀；请手动重启宿主应用'};
    return {attempted:false,note:`宿主应用自动修复未执行（${result.reason}${result.error ? '：' + result.error : ''}），需人工处理`};
  }
  async probeDesigner(p) {
    const member=p.bindings?.ui_reviewer, link=member?.wake;
    if (!ui.enabled(p) || !link || (!p.uiJob && !member.uiOffline)) return;
    let thread;
    try {
      ({thread}=await hostCall.read(this.forProvider(link.provider),link,this.readTimeoutMs));
    } catch { return; } // A transient transport error cannot revoke a claimed review.
    const current=this.store.state.projects[p.id],b=current?.bindings?.ui_reviewer;
    if (this.stopped || b?.clientId!==member.clientId || thread?.id!==link.threadId) return;
    const offline=thread.reachable===false || ['offline','closed','terminated'].includes(thread.status?.type);
    if (!offline && (!thread.cwd || !sessionBinding.sameWorkspace(p.workspace,thread.cwd) ||
        !(thread.reachable===true || ['idle','active','busy','running'].includes(thread.status?.type)))) return;
    if (!!b.uiOffline===offline) return;
    this.store.change(s=>{
      const q=s.projects[p.id];
      q.bindings.ui_reviewer.uiOffline=offline;
      if (!offline && q.uiJob) ui.rearm(q,bindingKey(q.uiJob));
      this.store.event(s,offline?'ui_offline':'ui_restored',{projectId:p.id,role:'ui_reviewer'});
    });
  }
  async scan(targets) {
    for(const p of Object.values(this.store.state.projects)) {
      if(this.stopped || this.desktop.d.pendingSettlements.size)return;
      if(targets && !targets.has(p.id))continue;
      if(p.paused||p.completedAt||p.mode!=='desktop')continue;
      require('./brain-attention.cjs').reconcile(this.desktop.d,p.id);
      const reviewer=p.bindings?.reviewer;
      // A verified member waiting for user authorization does not need a
      // second host read. A restart still requires the first presence check.
      const waiting=require('./startup.cjs').waiting(p);
      if(reviewer?.wake && ((!targets && !waiting) || !require('./pre-review.cjs').online(this.desktop.d,p))) {
        try {
          const info=await hostCall.read(this.forProvider(reviewer.wake.provider),reviewer.wake,this.readTimeoutMs);
          if(info.thread?.id===reviewer.wake.threadId && sessionBinding.sameWorkspace(p.workspace, info.thread.cwd) &&
              (['idle','active','busy','running'].includes(info.thread?.status?.type) || info.thread.reachable===true)) {
            if(this.store.state.projects[p.id].bindings?.reviewer?.clientId===reviewer.clientId)
              require('./pre-review.cjs').touch(this.desktop.d,{projectId:p.id,role:'reviewer',clientId:reviewer.clientId});
          }
        } catch { /* A stale wake binding is not proof of presence. */ }
        finally { if(this.desktop.d.reviewerChecks?.get(p.id)===reviewer.clientId)this.desktop.d.reviewerChecks.delete(p.id); }
      }
      if(this.stopped || this.desktop.d.pendingSettlements.size)return;
      if(waiting || this.store.state.projects[p.id].recovery)continue;
      if (p.resumeWake) {
        const resume = () => require('./resume-wake.cjs').deliver(this,p.id);
        await (this.desktop.d.work ? this.desktop.d.work.notify(p.id,resume) : resume());
      }
      await this.probeDesigner(p);
      const current=this.store.state.projects[p.id];
      const uiJob=current && ui.activeJob(current);
      if (uiJob) {
        const binding=current.bindings?.[bindingKey(uiJob)];
        const marker=ui.wakeMarker(current);
        if (marker && binding?.armed && binding.wake && uiJob.wakeNotice?.status!=='sent') {
          await this.notify(current,binding,marker,
            'task-dispatch 有 UI 审核待办。使用本会话凭据实际执行 desktop-client claim，按正式任务处理并 submit。','请核对 UI 审核员接收状态。');
        }
        continue;
      }
      require('./planning.cjs').reconcile(this.store,p.id);
      const job=require('./brain-jobs.cjs').next(this.store.state.projects[p.id]);
      if(job?.kind==='scope_attention')await this.scopeNotice(p.id);
      else if(job?.kind==='task_attention')await this.attentionNotice(p.id);
      else if(job?.kind==='stage_attention'||job?.kind==='stage_review')await this.batchNotice(p.id);
      else await this.planningNotice(p.id);
      for(const t of Object.values(p.tasks)) {
        const r=t.attempts.at(-1),b=r&&p.bindings?.[bindingKey(r)];
        if(!r||r.settled||!r.delivery||!b?.wake||!b.armed||r.claimedBy)continue;
        const update=value=>{
          const old=this.store.state.projects[p.id].tasks[t.id].attempts.find(a=>a.id===r.id)?.wakeNotice;
          if(JSON.stringify(old)===JSON.stringify({...old,...value}))return;
          this.store.change(s=>{const run=s.projects[p.id].tasks[t.id].attempts.find(a=>a.id===r.id);run.wakeNotice={...run.wakeNotice,...value};});
        };
        // [AI-added] 2026-09-17 18:43: Reconcile one automatic reminder and explicit operator reminders separately.
        const notice=r.wakeNotice||{},elapsed=at=>Date.now()-Date.parse(at||'') >= TASK_CLAIM_GRACE_MS;
        let followup=notice.manualReminder||notice.reminder;
        if(notice.status==='sent'&&!followup&&elapsed(notice.at)){
          followup={kind:'automatic',count:1,status:'pending',marker:`TASK-DISPATCH-WAKE:${r.id}:REMINDER:1`,requestedAt:new Date().toISOString()};
          update({claimStatus:'reminder_pending',reminder:followup});
        }
        // [AI-added] 2026-09-19: Anchor the reminder grace on the first attempt. Moving the anchor on
        // every resend kept elapsed() permanently false, so the attempt never escalated to stalled.
        const anchor=followup&&(followup.at||followup.lastAttemptAt||followup.requestedAt);
        if(notice.status==='sent'&&['sent','uncertain'].includes(followup?.status)&&elapsed(anchor)){
          // [AI-added] 2026-09-19: Separate "delivered but unclaimed" from "accepted but never landed".
          update(followup.status==='uncertain'
            ? {claimStatus:'stalled',error:'The reminder was accepted by the target host but never appeared in its session history; the host most likely refused the invocation. Restart the target app, then retry the task.'}
            : {claimStatus:'stalled',error:'Wake delivered but the task remains unclaimed after the reminder grace period.'});
          continue;
        }
        if (notice.status === 'sent') {
          if (!followup || followup.status === 'sent') continue;
          await this.notify(p, b, followup.marker, `task-dispatch 的任务 ${t.id} 已通知但仍未领取。请立即使用本会话已有凭据执行 desktop-client claim，核对 attemptId 后继续处理并 submit，按回执继续。不要只回复文字或重复启动 wait。`,
            'Reminder delivery uncertain; check the target conversation before requesting another reminder.', t.id);
          continue;
        }
        const message = b.wake.provider === 'codex' ? `task-dispatch 有待处理任务。项目 ${p.id}，任务 ${t.id}，角色 ${r.role}。请用本会话已有凭据执行 desktop-client claim 领取正式任务，处理并 submit，按回执继续。parked:true 时结束回合。不要轮询、调用 wait 或直接读取 state.json。通知不等于任务已领取，先核对 claim 返回的 attemptId。` : `task-dispatch 有待处理任务。项目 ${p.id}，任务 ${t.id}，角色 ${r.role}。必须立即调用终端/命令工具，原样复用本会话已有的客户端、credential 和 data 路径，实际执行 desktop-client claim 领取正式任务；不得只展示、复述或建议命令，不得凭记忆重写路径。若宿主无法调用终端，明确报告阻塞。处理并 submit，按回执继续。parked:true 时结束回合。不要轮询、调用 wait 或直接读取 state.json。通知不等于任务已领取，先核对 claim 返回的 attemptId。`;
        await this.notify(p, b, 'TASK-DISPATCH-WAKE:' + r.id, message,
          'Delivery uncertain; no automatic resend. Check target conversation; manually claim/park if needed.', t.id);
      }
    }
  }
  async planningNotice(projectId) {
    const p=this.store.state.projects[projectId],q=p.planning,b=p.bindings?.brain;
    if(!q||q.state!=='pending'||!b?.wake||!b.armed||q.needsAttention||Object.values(p.tasks).some(t=>['running','reviewing','uncertain'].includes(t.state)))return;
    const marker='TASK-DISPATCH-PLANNING:'+q.id;
    const update=value=>this.store.change(s=>{const v=s.projects[projectId].planning;if(v?.id===q.id)v.wakeNotice={...v.wakeNotice,...value};});
    // [AI-added] 2026-09-14 22:06
    if(q.wakeNotice?.status==='sent'){
      // [AI-added] 2026-09-14 22:59
      if((b.wake.provider)==='codex')return;
      const sentAt=Date.parse(q.wakeNotice.at);
      if(!Number.isFinite(sentAt)||Date.now()-sentAt<PLANNING_CLAIM_GRACE_MS)return;
      let info;
      try {
        info = await hostCall.read(this.forProvider(b.wake.provider), b.wake, this.readTimeoutMs);
        sessionBinding.assertIdentity(info, b.wake, p.workspace);
      } catch (error) {
        if (this.canNotify(this.store.state.projects[projectId], marker, b)) update({error:error.message});
        return;
      }
      if (info.thread.status?.type !== 'idle' || !this.canNotify(this.store.state.projects[projectId], marker, b)) return;
      this.store.change(s=>{
        const current=s.projects[projectId],planning=current?.planning,binding=current?.bindings?.brain;
        if(planning?.id!==q.id||planning.state!=='pending'||planning.needsAttention||planning.wakeNotice?.status!=='sent'||!binding?.armed)return;
        planning.needsAttention=true;
        planning.wakeNotice.error='Planning wake was delivered but remained unclaimed after the grace period.';
        this.store.event(s,'planning_stalled',{projectId,planningId:planning.id});
      });
      return;
    }
    const obligation=q.resetTaskIds?.length?'Web 重置后需重新登记阶段':q.kind==='initial'?'用户已在 Web 管理端确认开始，现有初始规划待办':'验收后尚有阶段收尾待办';
    const target = q.goalId ? '，所属目标 ' + q.goalId : '';
    const message = p.goals || q.resetTaskIds?.length ? `项目 ${projectId} ${obligation}${target}。使用已有凭据实际 claim，按正式 planning 回执办理。沿用现有成员与开始授权；空队列保留待命。`
      : b.wake.provider === 'codex' ? `项目 ${projectId} ${obligation}。请用已有凭据 claim，按 kind=planning 的要求同步计划并登记已授权后续任务，或记录具体阻塞，再 closeout。空队列不代表项目完成；不要直接 park。`
      : `项目 ${projectId} ${obligation}。必须立即调用终端/命令工具，原样复用本会话已有的客户端、credential 和 data 路径，实际执行 claim；不得只展示、复述或建议命令，不得凭记忆重写路径。若宿主无法调用终端，明确报告阻塞。领取后按 kind=planning 的要求同步计划并登记已授权后续任务，或记录具体阻塞，再实际执行 closeout。空队列不代表项目完成；不要直接 park。`;
    await this.notify(p, b, marker, message, '阶段收尾通知送达不确定，请人工检查；不自动重发。');
  }
  async scopeNotice(projectId) {
    const p=this.store.state.projects[projectId],job=require('./scope-recovery.cjs').job(p),b=p.bindings?.brain;
    if(!job||!b?.wake||!b.armed)return;
    const q=p.tasks[job.taskId].scopeAlert;
    if(q.wakeNotice?.status==='sent')return;
    const marker='TASK-DISPATCH-SCOPE:'+q.id;
    const message = b.wake.provider === 'codex' ? `项目 ${projectId} 的任务 ${job.taskId} 越界纠正需要大脑处理。请用已有凭据 claim 读取 scope_attention，按实际 alertId 执行 recovery-preview 和 recover，越界纠正保留原执行员与权限。`
      : `项目 ${projectId} 的任务 ${job.taskId} 越界纠正需要大脑处理。必须立即调用终端/命令工具，原样复用本会话已有的客户端、credential 和 data 路径，实际执行 claim 读取 scope_attention；不得只展示、复述或建议命令，不得凭记忆重写路径。若宿主无法调用终端，明确报告阻塞。按实际 alertId 执行 recovery-preview 和 recover，越界纠正保留原执行员与权限。`;
    await this.notify(p, b, marker, message, '越界阻塞通知送达不确定，不自动重发。');
  }
  async attentionNotice(projectId) {
    const p=this.store.state.projects[projectId],job=require('./brain-attention.cjs').job(p),b=p.bindings?.brain;
    if(!job||!b?.wake||!b.armed)return;
    const q=p.tasks[job.taskId].attention;
    if(q.wakeNotice?.status==='sent')return;
    const marker='TASK-DISPATCH-ATTENTION:'+q.id;
    const message = b.wake.provider === 'codex' ? `项目 ${projectId} 的任务 ${job.taskId} 处于 ${q.kind} 状态，需要大脑处理。请用已有凭据 claim 读取 task_attention，按实际 alertId 执行 recovery-preview 和 recover。技术故障自行处置，确需用户决定才用 attention-ack --wait-reason。`
      : `项目 ${projectId} 的任务 ${job.taskId} 处于 ${q.kind} 状态，需要大脑处理。必须立即调用终端/命令工具，原样复用本会话已有的客户端、credential 和 data 路径，实际执行 claim 读取 task_attention；不得只展示、复述或建议命令，不得凭记忆重写路径。若宿主无法调用终端，明确报告阻塞。按实际 alertId 执行 recovery-preview 和 recover。技术故障自行处置，确需用户决定才用 attention-ack --wait-reason。`;
    await this.notify(p, b, marker, message, '任务阻塞通知送达不确定，不自动重发。');
  }
  async batchNotice(projectId){
    const p=this.store.state.projects[projectId],job=require('./stage-review.cjs').job(p),binding=p.bindings?.brain;
    if(!job||!binding?.wake||!binding.armed||this.desktop.d.pendingSettlements.size)return;
    const batch=p.reviewStages[job.roundId];if(job.kind==='stage_review'&&batch.attempt.claimedBy)return;
    const marker='TASK-DISPATCH-BATCH:'+(job.attemptId||job.alertId),notice=batch.wakeNotice?.marker===marker?batch.wakeNotice:{};
    if (notice.status === 'sent') {
      if (Date.now() - Date.parse(notice.at) > TASK_CLAIM_GRACE_MS && !notice.error) {
        this.store.change(s => Object.assign(s.projects[projectId].reviewStages[job.roundId].wakeNotice,
          {claimStatus:'stalled', error:'批次通知已送达但仍未领取，请核对会话；不会自动重复审核或换人。'}));
      }
      return;
    }
    await this.notify(p, binding, marker, `项目 ${projectId} 有 ${job.kind} 待办。立即调用终端工具，复用已有客户端、credential 和 data 路径实际执行 claim，按领取结果完成整阶段终审，或用 recovery-preview 和 recover 自行处置本次故障。不要仅展示命令；领取后按返回指令提交并 park。`,
      '批次通知送达不确定，请核对目标会话；不自动重发。');
  }
  async close(){this.stopped=true;clearImmediate(this.scheduled);this.pending.clear();await this.busy;}
}
module.exports={Wake};
