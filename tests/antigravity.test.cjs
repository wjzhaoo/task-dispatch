'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {pathToFileURL} = require('node:url');
const {AntigravityHost, startSidecar} = require('../runtime/adapters/antigravity-sidecar.cjs');
const {AntigravityWake} = require('../runtime/adapters/antigravity-wake.cjs');
const {WakeProviders} = require('../runtime/adapters/mimo-wake.cjs');
const {discover} = require('../runtime/core/session-discovery.cjs');

async function fixture(t) {
  const base = path.resolve('tmp');
  fs.mkdirSync(base, {recursive:true});
  const home = fs.mkdtempSync(path.join(base,'antigravity-'));
  const id = crypto.randomUUID(), workspace = path.join(home, '中文 project');
  const env = {ANTIGRAVITY_LS_ADDRESS:'127.0.0.1:12345', ANTIGRAVITY_CSRF_TOKEN:'fixture-host-secret', ANTIGRAVITY_CONVERSATION_ID:id};
  const conversation = {id, annotations:{}, state:{runState:'RUN_STATE_IDLE'}};
  const metadata = {workspaceUris:[pathToFileURL(workspace).href]};
  const sent = [];
  const host = new AntigravityHost({env, fetchImpl:async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:12345/product.v1.ConversationService/GetConversation');
    assert.equal(options.redirect,'error');
    assert.deepEqual(JSON.parse(options.body),{conversationId:id});
    assert.equal(options.headers['x-antigravity-csrf-token'],env.ANTIGRAVITY_CSRF_TOKEN);
    return Response.json(conversation);
  }, run:async ([command, recipient, content]) => {
    assert.equal(recipient,id);
    if (command === 'get-conversation-metadata') return {conversationMetadata:{metadata}};
    assert.equal(command,'send-message');
    sent.push(content);
    return {sendMessage:{recipientId:id, content}};
  }});
  const file = path.join(home,'bridge.json');
  const server = await startSidecar({file,host});
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(home,{recursive:true,force:true});
  });
  const providers = new WakeProviders({antigravity:{file,home,env}});
  const adapter = providers.forProvider('Antigravity');
  const binding = {provider:'antigravity', threadId:id, workspace};
  const transcript = path.join(home,'brain',id,'.system_generated','logs','transcript.jsonl');
  fs.mkdirSync(path.dirname(transcript),{recursive:true});
  const append = (type, content) => fs.appendFileSync(transcript, JSON.stringify({type,content}) + '\n');
  return {adapter,providers,host,binding,conversation,metadata,env,sent,append,file};
}

test('Antigravity queries the exact conversation and confirms a native delivery to that recipient', async t => {
  const f = await fixture(t);
  assert.ok(f.adapter instanceof AntigravityWake);
  assert.deepEqual((await f.adapter.verify(f.binding)).thread, {id:f.binding.threadId,cwd:f.binding.workspace,status:{type:'idle'}});
  const message = '[TASK-DISPATCH-WAKE:fixture] 请使用已有凭据领取任务 & 核对编号';
  assert.deepEqual(await f.adapter.send(f.binding,message), {delivered:true});
  assert.deepEqual(f.sent,[message]);
  assert.doesNotMatch(fs.readFileSync(f.file,'utf8'), /fixture-host-secret/);
});

test('Antigravity refuses invalid, mismatched, archived, busy or changed bindings before delivery', async t => {
  const f = await fixture(t);
  const message = '[TASK-DISPATCH-PLANNING:initial] 领取规划';
  await assert.rejects(f.adapter.verify({...f.binding,threadId:'../foreign'}), /UUID/);
  await assert.rejects(f.adapter.send({...f.binding,workspace:path.dirname(f.binding.workspace)},message), /workspace mismatch/);
  await assert.rejects(f.adapter.send({...f.binding,model:'another'},message), /original session model/);
  await assert.rejects(f.adapter.send({...f.binding,canSend:() => false},message), e => e.safeToRetry && /binding/.test(e.message));
  f.conversation.annotations.archived = true;
  await assert.rejects(f.adapter.send(f.binding,message), /archived/);
  delete f.conversation.annotations.archived;
  for (const runState of ['RUN_STATE_RUNNING','RUN_STATE_CANCELLING','RUN_STATE_UNKNOWN']) {
    f.conversation.state.runState = runState;
    await assert.rejects(f.adapter.send(f.binding,message), e => e.safeToRetry && /busy or.*unknown/.test(e.message));
  }
  f.conversation.id = crypto.randomUUID();
  await assert.rejects(f.adapter.verify(f.binding), /different ID/);
  f.env.ANTIGRAVITY_LS_ADDRESS = 'example.com:80';
  await assert.rejects(f.adapter.verify(f.binding), /loopback/);
  assert.deepEqual(f.sent,[]);
});

test('Antigravity reconciles an uncertain send only from the incoming system message', async t => {
  const f = await fixture(t), marker = '[TASK-DISPATCH-WAKE:fixture:REMINDER:1]';
  const message = marker + ' 再次领取';
  const nativeRun = f.host.run;
  f.host.run = async args => {
    if (args[0] === 'send-message') return {sendMessage:{recipientId:crypto.randomUUID(), content:args[2]}};
    return nativeRun(args);
  };
  await assert.rejects(f.adapter.send(f.binding,message), e => !e.safeToRetry && /unconfirmed/.test(e.message));
  f.append('PLANNER_RESPONSE',message);
  f.append('USER_INPUT',message);
  f.append('GENERIC','Message sent ' + marker);
  assert.deepEqual((await f.adapter.read(f.binding)).turns,[]);
  f.append('SYSTEM_MESSAGE','<SYSTEM_MESSAGE>\n[Message] timestamp=now sender=sidecar priority=MESSAGE_PRIORITY_HIGH content=' + message + '\n</SYSTEM_MESSAGE>');
  assert.deepEqual((await f.adapter.read(f.binding)).turns[0].items[0].content,[{text:marker}]);
  assert.deepEqual(await f.adapter.send(f.binding,message),{delivered:true,evidence:'transcript'});
});

test('Antigravity invitation discovery uses the receiving conversation and a user invitation', async t => {
  const f = await fixture(t), invitationId = crypto.randomUUID();
  const input = {workspace:f.binding.workspace,provider:'antigravity',invitationId};
  const text = '[TASK-DISPATCH-INVITE:' + invitationId + ']';
  f.append('PLANNER_RESPONSE',text);
  assert.equal((await discover(input,f.providers)).identified,false);
  f.append('USER_INPUT','接入 ' + text);
  assert.equal((await discover(input,f.providers)).sessionId,f.binding.threadId);
  delete f.env.ANTIGRAVITY_CONVERSATION_ID;
  assert.equal((await discover(input,f.providers)).identified,false);
});

test('Antigravity sidecar authenticates requests and consumes each idle check once', async t => {
  const f = await fixture(t), bridge = f.adapter.bridge();
  const denied = await fetch('http://127.0.0.1:' + bridge.port + '/inspect',{method:'POST'});
  assert.equal(denied.status,403);
  const {ticket} = await f.adapter.request(bridge,'prepare',f.binding);
  const extra = {ticket,message:'[TASK-DISPATCH-BATCH:stage] 验收'};
  const results = await Promise.allSettled([1,2].map(() => f.adapter.request(bridge,'send',f.binding,extra)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length,1);
  assert.equal(results.find(r => r.status === 'rejected').reason.safeToRetry,true);
  assert.equal(f.sent.length,1);
});

test('a parked Antigravity worker reconciles a lost receipt and claims the original task once', async t => {
  const f = await fixture(t), {workspace,threadId} = f.binding;
  fs.mkdirSync(workspace);
  const {Store} = require('../runtime/core/storage.cjs');
  const {Dispatcher} = require('../runtime/core/dispatcher.cjs');
  const {Desktop} = require('../runtime/core/desktop.cjs');
  const {Wake} = require('../runtime/core/wake.cjs');
  const store = new Store(path.join(path.dirname(workspace),'service'));
  try {
    const dispatcher = new Dispatcher(store,{maxConcurrent:2});
    const desktop = new Desktop(dispatcher), token = crypto.randomBytes(32).toString('hex');
    desktop.attach({workspace, role:'worker', clientId:'anti-worker', sessionId:threadId, token});
    const identity = desktop.authenticate(token);
    store.change(s => { s.projects[identity.projectId].startup = {state:'started'}; });
    const wake = new Wake(desktop,f.providers);
    await wake.bind(identity,{provider:'antigravity',threadId});
    assert.equal(wake.park(identity).parked,true);
    dispatcher.addTask(identity.projectId,{id:'T',title:'测试',instructions:'执行任务',acceptance:'已验证',allowedPaths:['README.md']});
    require('./stage-fixture.cjs').begin(dispatcher);
    dispatcher.tick();
    const deliver = f.host.deliver.bind(f.host);
    f.host.deliver = async (...args) => { await deliver(...args); throw Error('lost reply'); };
    const attempt = () => store.state.projects[identity.projectId].tasks.T.attempts.at(-1);
    await wake.run();
    await wake.run();
    assert.equal(attempt().wakeNotice.status,'uncertain');
    assert.equal(f.sent.length,1);
    f.append('SYSTEM_MESSAGE','[Message] timestamp=now sender=sidecar priority=high content=' + f.sent[0]);
    await new Wake(desktop,f.providers).run();
    assert.equal(attempt().wakeNotice.status,'sent');
    assert.ok(!attempt().claimedBy);
    assert.equal(desktop.claim(identity).attemptId,attempt().id);
    assert.equal(f.sent.length,1);
  } finally { store.close(); }
});
