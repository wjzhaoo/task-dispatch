'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { id, read, alive } = require('./storage.cjs');

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid>0 && pid<=0x7fffffff;
}
function validRecord(record) {
  return validPid(record?.pid) && typeof record.token==='string' &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(record.token);
}

// The recorded PID may belong to an earlier service instance. This is a
// read-only diagnostic, never permission to remove or take over a record.
function inspectCoordination(home) {
  const dir = require('./data-root.cjs').systemIndexRoot(home);
  const names = ['managed-work.json','managed-host.json','service-registry.json.lock','client-connect.lock'];
  return names.map(name=>{
    try {
      const record = read(path.join(dir,name));
      const valid = name==='client-connect.lock' ? validPid(record?.pid) && !!record.owner : validRecord(record);
      if(!valid)return {name,state:'invalid'};
      const info = {name,state:'present',recordedPid:record.pid,pidReachable:alive(record.pid)};
      if(name==='managed-work.json' && typeof record.projectId==='string')info.projectId=record.projectId;
      if(name==='managed-host.json' && typeof record.writing==='boolean')info.writing=record.writing;
      return info;
    } catch(e) {
      return {name,state:e.code==='ENOENT'?'absent':'unreadable'};
    }
  });
}

// Publish only complete records. linkSync is the exclusive create operation,
// even if two services both observed an empty slot a moment earlier.
function reserve(file, fields) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, {recursive:true, mode:0o700});
  const record = {...fields, pid:process.pid, token:id()};
  const temp = path.join(dir, record.token + '.tmp');
  fs.writeFileSync(temp, JSON.stringify(record), {flag:'wx', mode:0o600});
  try { fs.linkSync(temp, file); }
  finally { fs.rmSync(temp, {force:true}); }
  return record;
}

function release(file, record) {
  if (!record?.token || read(file).token !== record.token) throw Error('占用记录已更改，不能释放其他进程的操作');
  fs.unlinkSync(file);
}

// Metadata changes are synchronous and infrequent. Bound contention on another
// process and never reclaim a possibly live or damaged lock by age.
function withExclusiveUpdate(target, fn) {
  const file = target + '.lock';
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = performance.now() + 500;
  let record;
  for (;;) {
    try {
      if (!fs.existsSync(file)) {
        record = reserve(file, {operation:'metadata'});
        break;
      }
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (performance.now() >= deadline) throw Error('共享文件仍被占用，请核实其他服务状态后重试');
    Atomics.wait(wait, 0, 0, 10);
  }
  try { return fn(); }
  finally { release(file, record); }
}

module.exports = { reserve, release, withExclusiveUpdate, validPid, validRecord, inspectCoordination };
