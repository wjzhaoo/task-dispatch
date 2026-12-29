'use strict';
const path = require('node:path');
const fs = require('node:fs');
const {setTimeout: delay} = require('node:timers/promises');
const {coordinate} = require('./host-call.cjs');
const {reserve, release, validRecord} = require('./exclusive-record.cjs');
const {read, alive} = require('./storage.cjs');

// Probes, verification, send and adapter repair may all use the same desktop
// bridge files. A timeout rejects its caller, never the actual adapter promise.
class HostGate {
  constructor(wake, work) {
    this.wake = wake;
    this.work = work;
    this.file = path.join(work.index, 'managed-host.json');
  }
  wrap(adapter) {
    if (!adapter) return adapter;
    const guarded = {[coordinate]:(...args)=>this.run(...args)};
    for (const key of ['resolveTurn','verify','read','send','repairBridge']) {
      if (typeof adapter[key] === 'function') guarded[key] = adapter[key].bind(adapter);
    }
    return guarded;
  }
  async run(label, invoke, signal) {
    const writing = label === 'Host send' || label === 'Host repair';
    let record;
    while (!record) {
      if (this.wake.stopped || signal.aborted) throw Error('Host operation cancelled');
      if (this.timedOut) throw Error('上一次宿主调用仍未结束，暂停新的探测、改绑和发送');
      try {
        if (!fs.existsSync(this.file)) {
          record = reserve(this.file, {operation:label, root:this.work.root, writing});
          break;
        }
        const held = read(this.file);
        if (!validRecord(held) || !alive(held.pid))
          throw Error('旧宿主操作归属不明或进程已退出，请用 doctor 核实原服务和宿主，禁止抢占');
      } catch (error) {
        if (error instanceof SyntaxError) throw Error('宿主占用记录损坏，请用 doctor 核实原服务');
        if (error.code !== 'EEXIST' && error.code !== 'ENOENT') throw error;
      }
      await delay(12, undefined, {signal});
    }
    const pending = () => { this.timedOut = true; };
    signal.addEventListener('abort', pending, {once:true});
    if (writing) this.work.hostWrites++;
    try {
      if (this.wake.stopped || signal.aborted) throw Error('Host operation cancelled');
      return await invoke();
    } finally {
      signal.removeEventListener('abort', pending);
      this.timedOut = false;
      release(this.file, record);
      if (writing) {
        this.work.hostWrites--;
        this.work.refresh();
      }
    }
  }
}
module.exports = { HostGate };
