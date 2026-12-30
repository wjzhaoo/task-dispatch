'use strict';
// A service.lock elects one owner for a data root. This record elects a single
// project across roots, including after the service or its host disappears.
const fs = require('node:fs'), path = require('node:path');
const {read, alive} = require('./storage.cjs');
const {reserve,validPid,validRecord} = require('./exclusive-record.cjs');
const {systemIndexRoot} = require('./data-root.cjs');
const {pathKey} = require('./service-registry.cjs');
const PROTOCOL = 1;
const busy = '等待另一个受管文件任务结算。请先确认原任务和相关进程已停止，不要删除占用记录。';

function taskExecuting(p) {
  return Object.values(p.tasks).some(t=>['running','reviewing'].includes(t.state));
}
function taskInProgress(p) {
  if (p.uiJob) return true;
  return Object.values(p.tasks).some(t=>['running','reviewing','uncertain'].includes(t.state) ||
    t.attempts?.some(a=>!a.settled)) ||
    Object.values(p.reviewStages||{}).some(b=>b.attempt && !b.attempt.settled);
}
function outstanding(p) {
  return taskInProgress(p) ||
    (p.planning?.state==='pending' && ['sent','sending','uncertain'].includes(p.planning.wakeNotice?.status)) ||
    Object.values(p.brainActivities||{}).some(a=>!a.settledAt && !a.settled);
}

function optional(file) {
  try { return read(file); }
  catch(error) { if (error.code !== 'ENOENT') throw error; }
}

// Never reclaim an unknown owner by age or by pid. A previously running agent
// can keep editing after its service has exited. Only the originating service
// can reconcile the persisted state under its exclusive service.lock.
class WorkGate {
  constructor(dispatcher, {home}={}) {
    this.d=dispatcher;
    const root=dispatcher.store.root;
    this.index=systemIndexRoot(home || (process.env.NODE_TEST_CONTEXT ? root : undefined));
    this.file=path.join(this.index,'managed-work.json');
    this.root=pathKey(root);
    this.depth=0;
    this.hostWrites=0;
    this.owner=null;
    this.waiting=new Map();
  }
  reason(projectId) { return this.waiting.get(projectId) || null; }
  block(projectId,reason=busy) { this.waiting.set(projectId,reason);return false; }
  held(projectId) {
    const d=this.d, p=d.store.state.projects[projectId];
    return this.depth || this.hostWrites || d.active.has(projectId) || [...d.pendingSettlements.values()].some(a=>a.projectId===projectId)
      || (p && outstanding(p));
  }
  checkServices() {
    if (this.d.registryError) throw Error('无法核实服务清单。'+this.d.registryError);
    const index=optional(path.join(this.index,'service-registry.json'));
    if (index===undefined)return;
    if(index?.version!==2 || ![index.services,index.projects].every(map=>map && typeof map==='object' && !Array.isArray(map)))throw Error('无法核实服务清单');
    const roots=new Set([...Object.values(index.services).map(s=>s.root), ...Object.values(index.projects).map(p=>p.dataRoot)]);
    for (const root of roots) {
      if (!path.isAbsolute(root)) throw Error('无法核实服务目录');
      if(pathKey(root)===this.root)continue;
      const lock=optional(path.join(root,'service.lock'));
      if (lock!==undefined && (lock?.workProtocol !== PROTOCOL || !validPid(lock.pid) || !lock.owner))
        throw Error('检测到旧版或未知服务锁，请先核实旧任务并升级对应服务');
      const endpoint=optional(path.join(root,'endpoint.json'));
      if (endpoint!==undefined && !validPid(endpoint?.pid)) throw Error('无法核实服务进程，请先检查服务端点');
      const online=endpoint && alive(endpoint.pid);
      if (online && (endpoint.workProtocol!==PROTOCOL || endpoint.pid!==lock?.pid))
        throw Error('检测到未参与文件互斥的运行中服务，请先停止原任务并升级对应服务');
      if (!online) {
        // A stopped legacy service may still have a running external agent.
        const state = require('./service-registry.cjs').stateAt(root);
        if (state && Object.values(state.projects).some(outstanding))
          throw Error('离线项目仍有未结算的文件任务，请先恢复原服务并核实执行进程');
      }
    }
  }
  matches(record,projectId) {
    const state=this.d.store.state;
    const p=state.projects[projectId] || state.deletedProjects?.[projectId];
    return record && record.protocol===PROTOCOL && record.root===this.root && p &&
      record.projectId===projectId && record.workspace===pathKey(p.workspace) && validRecord(record);
  }
  verify() {
    const record=read(this.file);
    if(!this.matches(record,this.owner.projectId) || record.token!==this.owner.token ||
        read(this.d.store.lock).owner!==this.d.store.owner)throw Error('文件操作归属已变化，请先核实原任务');
  }
  recover(reconcile) {
    const record=optional(this.file);
    if (record?.root===this.root && optional(path.join(this.index,'managed-host.json'))?.writing)
      throw Error('旧宿主写操作尚未确认结束，禁止抢占或恢复');
    if(record && record.root===this.root) {
      if(!this.matches(record,record.projectId))throw Error('文件操作归属不明，无法恢复');
      this.owner=record;
      this.verify();
    }
    // Reconcile committed resets only after checking the previous host
    // writer and lock owner, before counting stale activities as live work.
    reconcile?.();
    const live=Object.values(this.d.store.state.projects).filter(outstanding);
    if(live.length>1)throw Error('多个项目仍有未结算的旧任务，请先核实旧进程，禁止并行恢复');
    this.refresh();
    if(live.length)this.require(live[0].id);
  }
  refresh() {
    if(!this.owner || this.d.store.batching || this.held(this.owner.projectId))return;
    try {
      this.verify();
      fs.unlinkSync(this.file);
      this.owner=null;
      this.waiting.clear();
    } catch(error) { this.block(this.owner.projectId,error.message); }
  }
  enter(projectId) {
    const p=this.d.store.state.projects[projectId];
    if (!p) throw Error('Unknown project');
    try {
      if(this.owner && this.owner.projectId!==projectId)this.refresh();
      if(this.owner) {
        if(this.owner.projectId!==projectId)return this.block(projectId);
        this.verify();
      } else {
        if(Object.values(this.d.store.state.projects).some(q=>q.id!==projectId && this.held(q.id)))
          return this.block(projectId);
        if (fs.existsSync(this.file)) {
          const prior = read(this.file);
          if (!validRecord(prior) || prior.protocol !== PROTOCOL || !prior.root || !prior.projectId)
            return this.block(projectId,'文件操作归属不明，请先核实原服务与未结算任务');
          return this.block(projectId,'项目 '+prior.projectId+' 正在占用文件任务名额。'+busy);
        }
        this.checkServices();
        this.owner=reserve(this.file,{protocol:PROTOCOL,root:this.root,projectId,workspace:pathKey(p.workspace)});
        this.verify();
      }
      this.waiting.delete(projectId);
      return true;
    } catch(error) {
      return this.block(projectId,error.code==='EEXIST'?busy:'无法核实文件互斥，已暂停派发。'+error.message);
    }
  }
  require(projectId) {
    if(!this.enter(projectId)) throw Error(this.reason(projectId));
  }
  assertHandover(projectId) {
    if (this.hostWrites) throw Error('宿主写操作尚未结束，不能改绑');
    if (this.d.active.has(projectId) || this.d.pendingSettlements.size)
      throw Error('Binding has an unfinished attempt or pending settlement. 等待准备、验证和回执结算完成后重试');
  }
  assertPlanning(projectId) {
    const p=this.d.store.state.projects[projectId];
    if (p && (taskInProgress(p) || this.d.active.has(projectId) || this.d.pendingSettlements.size))
      throw Error('Project still running or awaiting settlement. 请先完成当前任务或核实停止状态');
  }
  maintenance(fn, automatic) {
    this.refresh();
    const projects = Object.values(this.d.store.state.projects);
    // Empty stores have no project references and therefore no cleanup targets.
    if (!projects.length) return fn();
    if (this.owner || this.d.pendingSettlements.size || this.d.active.size || projects.some(outstanding)) {
      if (automatic) return null;
      throw Error('文件任务仍在进行或尚未结算，暂缓清理');
    }
    const projectId = projects[0].id;
    if (!this.enter(projectId)) {
      if (automatic) return null;
      throw Error(this.reason(projectId));
    }
    try { return fn(); }
    finally { this.refresh(); }
  }
  async notify(projectId,fn) {
    if(!this.enter(projectId))return;
    this.depth++;
    try { return await fn(); }
    finally { this.depth--;this.refresh(); }
  }
  run(projectId,fn) {
    this.require(projectId);
    this.depth++;
    try { return fn(); }
    finally { this.depth--; this.refresh(); }
  }
}
module.exports={WorkGate,PROTOCOL,outstanding,taskExecuting};
