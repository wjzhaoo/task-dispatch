'use strict';
const {bindingKey}=require('./core/bindings.cjs');
// [AI-added] 2026-09-12 11:00

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Store, read, atomic } = require('./core/storage.cjs');
const { Dispatcher } = require('./core/dispatcher.cjs');
const { Desktop } = require('./core/desktop.cjs');
const { validateConfig } = require('./core/config.cjs');
const { readJson } = require('./core/request.cjs');
async function serve(root, { wakeAdapter, port = 0, logger = () => {} } = {}) {
  const config = read(path.join(root, 'config.json')); validateConfig(config);
  const store = new Store(root);
  const tokenFile = path.join(root, 'admin-token');
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  const dispatcher = new Dispatcher(store, config);
  const serviceLog = value => { try { logger(value); } catch (error) { dispatcher.logError = error.message; } };
  const syncRegistry = () => {
    const registry = require('./core/service-registry.cjs');
    const result = registry.tryRegister(store.root, registry.workspacesOf(store.state));
    dispatcher.registryError = result.error;
  };
  const desktop = new Desktop(dispatcher);
  // [AI-added] 2026-09-15 18:56
const wake = new (require('./core/wake.cjs').Wake)(desktop, wakeAdapter || new (require('../packages/session-wake').WakeProviders)({qoder:{dataRoot:root}}));
  let stopping = false, timer, usageCollection = null, nextUsageCollection = 0;
  // [AI-added] 2026-09-16: Browser monitoring shares the existing service and business guards.
  const monitor = new (require('./core/monitor.cjs').Monitor)(store, dispatcher, wake);
  const admin = new (require('./admin.cjs').Admin)({ monitor, dispatcher, desktop, token, stop: () => close() });
  syncRegistry();
  try { dispatcher.recover(); } catch (e) { monitor.close(); admin.close(); store.close(); throw e; }
  const capture=store.onCommit;
  store.onCommit=(state,previous)=>{
    try { capture(state,previous); }
    finally { wake.committed(state,previous); }
  };
  const waiters = new Set();
  const server = http.createServer(async (req, res) => {
    if (await admin.handle(req, res)) return;
    let observedResult;
    const reply = (code, data) => { if(res.destroyed)return; observedResult = data; res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
    if (req.headers.origin) return reply(403, { error: 'Browser origins are not allowed' });
    if (req.method === 'POST' && req.url === '/desktop') {
      if (stopping) return reply(503, { error: 'Service stopping' });
      let identity, observedAction, observedInput;
      const requestStarted = Date.now();
      try { identity = desktop.authenticate((req.headers.authorization || '').replace(/^Bearer /, ''), {allowPending:true}); }
      catch (e) { return reply(401, { error: e.message }); }
      res.once('finish', () => { if (!stopping && observedAction && !identity.pending) monitor.contact(identity, observedAction, res.statusCode, Date.now() - requestStarted, { ...observedInput, ...observedResult }); });
      try {
        const v = await readJson(req);
        observedAction = v.action; observedInput = { taskId: v.taskId, attemptId: v.attemptId };
        const waited = identity.pending === true;
        if (waited) {
          if (v.action !== 'resume') return reply(401,{error:'Invalid desktop token; pending handover can only resume'});
          const abort = new AbortController(), cancel = () => abort.abort(); res.once('close',cancel);
          try {identity = await require('./core/connection.cjs').waitForHandover(wake,identity,v,monitor,abort.signal);}
          finally {res.off('close',cancel);}
          if (!identity) {identity={pending:true};return reply(200,{attached:false,handoverPending:true,nextAction:'resume',nextInstruction:'仍在等待旧端结算，继续当前 resume 进程；不重复 connect 或执行旧任务。'});}
        }
        desktop.assertBinding(identity);
        if (v.action === 'heartbeat') return reply(200,{ok:true});
        if (v.action === 'start-work') return reply(200,require('./core/startup.cjs').start(desktop,identity,v));
        if (v.action === 'resume') {const result=await require('./core/connection.cjs').resume(wake,identity,v);return reply(200,{attached:true,...(waited?desktop.status(identity):{}),...result});}
        if (v.action === 'park') return reply(200, wake.park(identity));
        if (v.action === 'detach') return reply(200,desktop.detach(identity,v.workerId,v.targetRole));
        if (v.action === 'assign') return reply(200,desktop.assign(identity,v));
        if (v.action === 'task-budget') return reply(200,desktop.taskBudget(identity,v));
        // [AI-added] 2026-09-21 09:38: Brain-authenticated recovery actions avoid administrator-token workarounds.
        if (v.action === 'recovery-preview') return reply(200,desktop.recoveryPreview(identity,v));
        if (v.action === 'recover') return reply(200,desktop.recover(identity,v));
        if (v.action === 'retry') return reply(200,desktop.retry(identity,v));
        if (v.action === 'revise-task') return reply(200,desktop.reviseTask(identity,v));
        if (v.action === 'resolve-task') return reply(200,desktop.resolveTask(identity,v));
        if (v.action === 'staff') return reply(200,desktop.staff(identity,v));
          if (v.action === 'status') return reply(200, desktop.status(identity));
          // [AI-added] 2026-09-22 09:55: Brain-only activity boundaries with authentic platform usage.
          if (v.action === 'activity-start') return reply(200,require('./core/brain-activities.cjs').start(desktop,identity,v));
          if (v.action === 'activity-end') return reply(200,require('./core/brain-activities.cjs').end(desktop,identity,v));
          // [AI-added] 2026-09-22 10:20: Explicit opt-in and separate shared receipt protocol.
          if (['stage-register','stage-submit','stage-resume'].includes(v.action)) return reply(200,require('./core/stage-review.cjs')[v.action.slice(6)](desktop,identity,v));
          // [AI-added] 2026-09-22 09:20: Authenticated, non-mutating attempt inspection.
          if (v.action === 'ui-preview') return reply(200,require('./core/ui-review.cjs').preview(desktop,identity,v));
          if (v.action === 'preflight') return reply(200, desktop.preflight(identity,v));
        if (v.action === 'finish-project') return reply(200, desktop.finishProject(identity));
        if (v.action === 'finish-goal') return reply(200, desktop.finishGoal(identity, v));
        if (v.action === 'scope-ack') {const result=require('./core/scope-recovery.cjs').acknowledge(desktop,identity,v);require('./core/brain-activities.cjs').autoEnd(desktop,identity,'scope:'+v.alertId);return reply(200,result);}
        if (v.action === 'attention-ack') return reply(200,require('./core/brain-attention.cjs').acknowledge(desktop,identity,v));
        if (v.action === 'claim') return reply(200, desktop.completion(identity) || {job:desktop.claim(identity)});
        if (v.action === 'submit') return reply(200, desktop.submit(identity, v));
        if (v.action === 'plan-many') return reply(200, desktop.planMany(identity, v.tasks));
        if (v.action === 'plan') return reply(200, desktop.plan(identity, v.task));
        if (v.action === 'closeout') return reply(200, desktop.closeout(identity, v));
        if (v.action === 'progress') return reply(200, desktop.progress(identity, v));
        if (v.action !== 'wait') throw Error('Unknown desktop action');
        const completedReply = () => {
          const completed=desktop.completion(identity);if(!completed)return false;
          reply(200,completed);return true;
        };
        if(completedReply())return;
        if (store.state.projects[identity.projectId].bindings[bindingKey(identity)].wake) throw Error('Wake enabled: use claim/park instead of wait');
        const first = desktop.claim(identity); if (first) return reply(200, { job: first });
        // Bounded HTTP polls are renewed by the local client, not by the LLM.
        let poll, timeout;
        const cleanup = () => { clearInterval(poll); clearTimeout(timeout); waiters.delete(cancel); res.off('close', cleanup); };
        const finish = (code, value) => { cleanup(); if (!res.destroyed) reply(code, value); };
        const cancel = () => finish(503, { error: 'Service stopping' });
        waiters.add(cancel); res.once('close', cleanup);
        poll = setInterval(() => { try {
          const completed=desktop.completion(identity);
          if(completed){finish(200,completed);return;}
          const job = desktop.claim(identity); if (job) finish(200, { job });
        } catch (e) { finish(400, { error: e.message }); } }, 250);
        timeout = setTimeout(() => finish(200, require('./core/wait-policy.cjs').idle()), 20000);
        return;
      } catch (e) { return reply(400, { error: e.message }); }
    }
    const supplied = Buffer.from(req.headers.authorization || ''), expected = Buffer.from('Bearer ' + token);
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return reply(401, { error: 'Unauthorized' });
    if (req.headers.origin) return reply(403, { error: 'Browser origins are not allowed' });
    if (req.method === 'GET' && req.url.startsWith('/ready')) {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/ready') return reply(404, {error:'Not found'});
      try { return reply(200, {ready:!stopping, connectionProtocol:require('./core/connection.cjs').PROTOCOL,
        workProtocol:require('./core/work-gate.cjs').PROTOCOL, ...require('./core/connection.cjs').ready(desktop, Object.fromEntries(url.searchParams))}); }
      catch (error) { return reply(400,{error:error.message}); }
    }
    // [AI-added] 2026-09-14 19:48
    if (req.method === 'GET' && req.url === '/status') return reply(200, { ...store.state, runtimeVersion: require('../package.json').version, usage: require('./core/usage.cjs').summary(store.state), usageError:dispatcher.usageError, storage: dispatcher.storageStatus, active: [...dispatcher.active.keys()], stopping: dispatcher.stopping, fatal: dispatcher.fatal?.message });
    if (req.method !== 'POST' || req.url !== '/command') return reply(404, { error: 'Not found' });
    if (stopping) return reply(409, { error: 'Service stopping' });
    try {
      const v = await readJson(req);
      switch (v.action) {
        case 'create-web-project': { const result = require('./core/project-setup.cjs').create(dispatcher, v.setup); syncRegistry(); return reply(200, result); }
        case 'add-project': dispatcher.addProject(v.project); syncRegistry(); break;
        case 'connect': { const began=Date.now(), before=Object.keys(store.state.projects).length; const result=await require('./core/connection.cjs').connect(wake,v); if(Object.keys(store.state.projects).length!==before)syncRegistry(); reply(200,result); if(result.attached)monitor.contact(result.registration,'connect',200,Date.now()-began); return; }
        case 'add-task': dispatcher.addTask(v.projectId, v.task); break;
        case 'pause': dispatcher.pause(v.projectId, true); break;
        case 'resume': dispatcher.pause(v.projectId, false); break;
        case 'finish-project': dispatcher.finishProject(v.projectId); break;
        case 'reopen-project': dispatcher.finishProject(v.projectId,true); break;
        case 'retry': dispatcher.retry(v.projectId, v.taskId, v.confirmedStopped, v.restartWorker === true); break;
        case 'budget': dispatcher.budget(v.projectId, v.maxTurns); break;
        case 'task-budget': dispatcher.taskBudget(v.projectId,v.taskId,v.additionalAttempts,v.reason); break;
        case 'configure-validation': dispatcher.configureValidation(v.projectId,v.config,v.profileName); break;
        case 'configure-snapshot': dispatcher.configureSnapshot(v.projectId, v.config); break;
        case 'usage': return reply(200, require('./core/usage.cjs').summary(store.state, v.projectId));
        case 'collect-usage': return reply(200, await require('./core/codex-usage.cjs').collect(dispatcher));
        case 'record-usage': return reply(200, require('./core/usage.cjs').record(store, v.projectId, v.taskId, v.attemptId, v.usage));
        case 'configure-storage': {
          const config = require('./core/maintenance.cjs').policy(v.config);
          store.change(s => { s.storagePolicy = config; }); break;
        }
        case 'cleanup-preview': return reply(200, require('./core/maintenance.cjs').plan(dispatcher));
        case 'cleanup-apply': return reply(200, require('./core/maintenance.cjs').apply(dispatcher, v.previewId));
        case 'stop': reply(200, { ok: true }); setImmediate(() => close()); return;
        default: throw Error('Unknown operator action');
      }
      reply(200, { ok: true }); dispatcher.tick();
    } catch (e) { reply(400, { error: e.message }); }
  });
  server.requestTimeout = 10000; server.headersTimeout = 10000;
  async function close() {
    if (stopping) return; stopping = true; clearInterval(timer);
    serviceLog({at:new Date().toISOString(),level:'info',event:'service_stopping',runtimeVersion:require('../package.json').version,instanceId:monitor.instanceId,pid:process.pid,dataRoot:root});
    monitor.close(); admin.close();
    for (const cancel of [...waiters]) cancel();
    await wake.close();
    await dispatcher.stop();
    await usageCollection;
    const closed = new Promise(resolve => server.close(resolve));
    // Also close connections accepted just before shutdown but not yet registered as waiters.
    server.closeAllConnections();
    await closed;
    const endpoint = path.join(root, 'endpoint.json');
    if (fs.existsSync(endpoint)) fs.unlinkSync(endpoint);
    store.close();
  }
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); }); }
  catch (e) { monitor.close(); admin.close(); store.close(); throw e; }
  atomic(path.join(root, 'endpoint.json'), { pid: process.pid, port: server.address().port, workProtocol:require('./core/work-gate.cjs').PROTOCOL, version: require('../package.json').version });
  serviceLog({at:new Date().toISOString(),level:'info',event:'service_started',runtimeVersion:require('../package.json').version,nodeVersion:process.version,instanceId:monitor.instanceId,pid:process.pid,port:server.address().port,dataRoot:root});
  let nextMaintenance = 0;
  const maintenance = () => {
    if (Date.now() < nextMaintenance || dispatcher.active.size) return;
    nextMaintenance = Date.now() + 60000;
    try {
      const m = require('./core/maintenance.cjs'), p = m.plan(dispatcher);
      let reclaimed = 0;
      if (p.policy.automatic && p.entries.length) {
        const result = m.apply(dispatcher, p.previewId, Date.now(), true);
        if (result) reclaimed = result.reclaimedBytes;
        else nextMaintenance = Date.now() + 5000;
      }
      dispatcher.storageBlocked = p.totalBytes - reclaimed > p.policy.maxBytes;
      dispatcher.storageStatus = { totalBytes:p.totalBytes-reclaimed,maxBytes:p.policy.maxBytes,blocked:dispatcher.storageBlocked,checkedAt:new Date().toISOString() };
    } catch (e) { dispatcher.storageBlocked = true; dispatcher.storageStatus = { blocked: true, error: e.message }; }
  };
  maintenance();
  timer = setInterval(() => {
    if (admin.streams.size) monitor.tick();
      // [AI-added] 2026-09-22 09:20: No agent wake while durable receipt recovery is pending.
      if (dispatcher.registryError && Date.now() >= nextMaintenance) syncRegistry();
      maintenance(); dispatcher.tick(); if(!dispatcher.pendingSettlements.size)wake.tick();
    if (!usageCollection && Date.now() >= nextUsageCollection && !stopping) {
      nextUsageCollection = Date.now() + 300000;
      usageCollection = require('./core/codex-usage.cjs').collect(dispatcher).catch(e => { dispatcher.usageError = e.message; }).finally(() => { usageCollection = null; });
    }
  }, 1000); // Local polling only; usage collection reads local logs, never calls a model.
  dispatcher.tick();
  return { server, dispatcher, store, monitor, admin, close };
}
module.exports = { serve, validateConfig };
