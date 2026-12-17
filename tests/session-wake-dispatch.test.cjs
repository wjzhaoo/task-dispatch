'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {Wake} = require('../runtime/core/wake.cjs');

function fixture() {
  const workspace = process.cwd();
  const connection = {clientId:'owner', armed:true, sessionId:'room', provider:'codex',
    wake:{provider:'codex', threadId:'room', turnId:'turn'}};
  const run = {id:'attempt', delivery:{}, role:'worker'};
  const task = {id:'T', state:'running', attempts:[run]};
  const project = {id:'p', mode:'desktop', workspace, tasks:{T:task}, startup:{state:'started'}, bindings:{worker:connection}};
  const store = {state:{version:2, projects:{p:project}}, change(fn) {return fn(this.state);}};
  const desktop = {store, d:{store, pendingSettlements:new Set()}};
  const sent = [];
  const adapter = {
    read:async () => ({thread:{id:'room', cwd:workspace, status:{type:'idle'}}, turns:[]}),
    send:async (b, text) => {assert.ok(b.canSend()); sent.push(text);}
  };
  const wake = new Wake(desktop, adapter);
  return {wake, adapter, project, task, run, connection, sent, store};
}

test('the dispatch path checks identity, ownership and task eligibility after host I/O', async () => {
  for (const scenario of ['wrong-id','wrong-cwd','replaced','paused','claimed','revoked','completed']) {
    const f = fixture(), read = f.adapter.read;
    f.adapter.read = async () => {
      const result = await read();
      if (scenario === 'wrong-id') result.thread.id = 'other';
      if (scenario === 'wrong-cwd') result.thread.cwd = require('node:path').dirname(f.project.workspace);
      if (scenario === 'replaced') f.project.bindings.worker = {...f.connection, clientId:'replacement'};
      if (scenario === 'paused') f.project.paused = true;
      if (scenario === 'claimed') f.run.claimedBy = 'owner';
      if (scenario === 'revoked') f.connection.armed = false;
      if (scenario === 'completed') f.project.completedAt = 'now';
      return result;
    };
    await f.wake.run();
    assert.equal(f.sent.length, 0, scenario);
    assert.notEqual(f.run.wakeNotice?.status, 'sent');
  }
});

test('concurrent dispatch ticks reserve the same attempt once and manual reminders keep their own marker', async () => {
  const f = fixture();
  await Promise.all([f.wake.run(), f.wake.run()]);
  assert.equal(f.sent.length, 1);
  const marker = 'TASK-DISPATCH-WAKE:attempt:MANUAL:operator';
  f.run.wakeNotice.manualReminder = {marker, kind:'manual', status:'pending', reason:'test'};
  await f.wake.run();
  await f.wake.run();
  assert.equal(f.sent.length, 2);
  assert.ok(f.sent[1].startsWith('[' + marker + '] '));
  assert.equal(f.run.wakeNotice.manualReminder.reason, 'test');
  assert.equal(f.run.wakeNotice.manualReminder.status, 'sent');
  assert.equal(f.run.wakeNotice.claimStatus, 'reminded');
  assert.equal(f.run.wakeNotice.marker, 'TASK-DISPATCH-WAKE:attempt');
  assert.deepEqual(Object.keys(f.store.state).sort(), ['projects','version']);
});

test('Web Continue reconciles an exact legacy marker only on the verified original thread', async () => {
  const f = fixture();
  const resume = require('../runtime/core/resume-wake.cjs');
  f.run.claimedBy = f.connection.clientId;
  f.connection.armed = false;
  resume.schedule(f.project);
  const notice = f.project.resumeWake;
  notice.status = 'uncertain';
  const thread = {id:'room', cwd:f.project.workspace, status:{type:'idle'}};
  const read = (identity, text) => async () => ({thread:identity,
    turns:[{items:[{type:'userMessage', content:[{text}]}]}]});
  for (const identity of [{}, {...thread, id:'other'}, {...thread, cwd:'different'}]) {
    f.adapter.read = read(identity, notice.marker);
    await resume.deliver(f.wake, f.project.id);
    assert.equal(notice.status, 'uncertain');
  }
  f.adapter.read = read(thread, notice.marker + '-other');
  await resume.deliver(f.wake, f.project.id);
  assert.equal(notice.status, 'uncertain');
  f.adapter.read = read(thread, notice.marker);
  await resume.deliver(f.wake, f.project.id);
  assert.equal(notice.status, 'sent');
  assert.equal(f.sent.length, 0);
});

test('planning, scope, attention and stage notifications keep their version 2 receipt locations', async () => {
  for (const kind of ['PLANNING', 'SCOPE', 'ATTENTION', 'BATCH']) {
    const f = fixture();
    f.project.bindings = {brain:f.connection};
    f.task.state = 'blocked';
    let record;
    if (kind === 'PLANNING') record = f.project.planning = {id:'job', state:'pending', acceptedTaskIds:[]};
    if (kind === 'SCOPE') record = f.task.scopeAlert = {id:'job'};
    if (kind === 'ATTENTION') record = f.task.attention = {id:'job', kind:'blocked'};
    if (kind === 'BATCH') {
      record = {id:'round', state:'ready', attempt:{id:'job', delivery:{}}, frozenMembers:[]};
      f.project.reviewStages = {round:record};
    }
    await f.wake.run();
    await f.wake.run();
    const marker = 'TASK-DISPATCH-' + kind + ':job';
    assert.equal(f.sent.length, 1, kind);
    assert.ok(f.sent[0].startsWith('[' + marker + '] '));
    assert.equal(record.wakeNotice.status, 'sent');
    assert.equal(record.wakeNotice.marker, marker);
  }
});
