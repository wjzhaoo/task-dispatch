'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createSessionWake, invitationMarker, WAKE_PROVIDERS} = require('../packages/session-wake');

const workspace = process.cwd();
const input = {key:'主设计', provider:'demo', sessionId:'actual-session', workspace};
const message = {id:'request:一', message:'请继续处理设计需求。'};
const history = (text, type = 'userMessage') => [{items:[{type, content:[{text}]}]}];
const info = (b, status = 'idle', turns = []) => ({
  thread:{id:b.threadId, cwd:workspace, status:{type:status}}, turns
});

function directory(t) {
  const base = path.resolve('tmp');
  fs.mkdirSync(base, {recursive:true});
  const root = fs.mkdtempSync(path.join(base, 'session-wake-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true, maxRetries:5}));
  return root;
}

function fixture(t, options = {}) {
  let state;
  const store = {load:() => state, save:value => { state = value; }};
  const sent = [];
  const adapter = {
    verify:b => info(b), read:b => info(b),
    send:(b, text) => { assert.ok(b.canSend()); sent.push(text); return {delivered:true}; }
  };
  function open(extra) {
    const sessions = createSessionWake({store, adapters:{demo:adapter}, ...options, ...extra});
    t.after(() => sessions.close());
    return sessions;
  }
  return {adapter, sent, store, open, sessions:open()};
}

test('an empty project can use the copied package, all built-ins and its offline example', t => {
  const cwd = directory(t), lib = path.join(cwd, 'node_modules', 'session-wake');
  fs.cpSync(path.resolve('packages/session-wake'), lib, {recursive:true});
  const run = args => execFileSync(process.execPath, args,
    {cwd, env:{...process.env, NODE_PATH:''}, windowsHide:true, encoding:'utf8'});
  const output = run(['-e', `
    const api = require('session-wake');
    const providers = new api.WakeProviders();
    for (const name of api.WAKE_PROVIDERS) {
      if (typeof providers.forProvider(name).send !== 'function') throw Error(name);
    }
    const root = require('node:path').resolve('node_modules/session-wake');
    for (const file of Object.keys(require.cache)) if (!file.startsWith(root)) throw Error(file);
    console.log(api.WAKE_PROVIDERS.length);
  `]);
  assert.equal(Number(output), 7);
  const example = run([path.join(lib, 'example.cjs')]);
  assert.match(example, /恢复后已去重 true/);
  assert.equal(example.match(/模拟收件/g).length, 1);
});

test('all seven providers bind, verify, report status and wake the selected session', async t => {
  const f = fixture(t);
  const adapters = Object.fromEntries(WAKE_PROVIDERS.map(name => [name, {
    ...f.adapter, resolveTurn:() => 'real-turn',
    verify:b => ({...info(b), model:'host/model'}),
    send(b, text) {
      assert.equal(b.provider, name);
      assert.equal(b.threadId, name + '-session');
      assert.equal(b.workspace, workspace);
      return f.adapter.send(b, text);
    }
  }]));
  const sessions = f.open({adapters});
  const aliases = {qoder:'qoder-cn', opencode:'open-code', codearts:'codeartsdoer'};
  for (const name of WAKE_PROVIDERS) {
    const key = name + '-key';
    const entry = await sessions.bind({key, provider:aliases[name] || name, workspace, sessionId:name + '-session'});
    assert.equal(entry.provider, name);
    if (name === 'codex') assert.equal(entry.turnId, 'real-turn');
    if (name === 'mimo') assert.equal(entry.model, 'host/model');
    assert.equal((await sessions.status(key)).status, 'idle');
    assert.equal((await sessions.wake(key, message)).status, 'sent');
  }
  assert.equal(sessions.list().length, 7);
  assert.equal(new Set(f.sent).size, 7);
  assert.ok(f.sent.every(text => text.endsWith(message.message)));
  assert.equal(sessions.unbind('codex-key'), true);
  assert.equal(sessions.unbind('codex-key'), false);
  assert.equal(sessions.getBinding('codex-key'), undefined);
  await assert.rejects(sessions.wake('codex-key', message), /No binding/);
});

test('file storage restores bindings and deduplicates concurrent calls, restarts and reattachment', async t => {
  const dataDir = directory(t), options = {store:undefined, dataDir};
  const f = fixture(t, options);
  const {sessions, adapter} = f;
  await sessions.bind(input);
  const stateFile = path.join(dataDir, 'session-wake.json');
  const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const send = adapter.send;
  adapter.send = (...args) => {
    assert.equal(Object.values(readState().deliveries)[0].status, 'sending');
    return send(...args);
  };
  const second = f.open();
  const results = await Promise.all([sessions, sessions, second].map(s => s.wake(input.key, message)));
  assert.ok(results.some(result => result.status === 'sent'));
  assert.equal(f.sent.length, 1);
  await sessions.close();
  await second.close();
  const restored = f.open();
  assert.deepEqual(restored.getBinding(input.key), input);
  assert.equal((await restored.wake(input.key, message)).duplicate, true);
  await assert.rejects(restored.wake(input.key, {...message, message:'other'}), /different content/);
  restored.unbind(input.key);
  await restored.bind(input);
  assert.equal((await restored.wake(input.key, message)).duplicate, true);
  assert.equal(f.sent.length, 1);
  assert.equal(JSON.stringify(readState()).includes(message.message), false);
  assert.deepEqual(fs.readdirSync(dataDir), ['session-wake.json']);
  fs.writeFileSync(stateFile, '{"version":999}');
  assert.throws(() => f.open(), /Invalid session-wake state/);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), '{"version":999}');
});

test('binding rejects ambiguous ownership and a changed host identity before sending', async t => {
  const {sessions, adapter, sent} = fixture(t);
  await assert.rejects(sessions.bind({...input, provider:'auto'}), /auto/);
  await assert.rejects(sessions.bind({...input, provider:'mimo'}), /not connected/);
  adapter.verify = () => info({threadId:'wrong'});
  await assert.rejects(sessions.bind(input), /identity mismatch/);
  adapter.verify = b => ({thread:{id:b.threadId, cwd:path.dirname(workspace)}});
  await assert.rejects(sessions.bind(input), /workspace mismatch/);
  assert.deepEqual(sessions.list(), []);
  delete adapter.verify;
  await sessions.bind(input);
  await assert.rejects(sessions.bind({...input, key:'other'}), /another key/);
  await assert.rejects(sessions.bind({...input, sessionId:'other'}), /already bound/);
  adapter.read = () => info({threadId:'wrong'});
  await assert.rejects(sessions.status(input.key), /identity mismatch/);
  await assert.rejects(sessions.wake(input.key, message), /identity mismatch/);
  adapter.read = b => ({thread:{id:b.threadId, cwd:path.dirname(workspace), status:{type:'idle'}}});
  await assert.rejects(sessions.wake(input.key, message), /workspace mismatch/);
  assert.equal(sent.length, 0);
});

test('discovery requires one user invitation in the exact workspace and bounds unavailable hosts', async t => {
  const {adapter, sessions, open} = fixture(t);
  const invitationId = randomUUID(), args = {provider:'demo', invitationId, workspace};
  const session = {id:input.sessionId, directory:workspace};
  adapter.sessions = () => [session, {id:'wrong', directory:path.dirname(workspace)}];
  let role = 'assistant';
  adapter.messages = s => {
    assert.equal(s.id, session.id);
    return [{info:{role}, parts:[{type:'text', text:invitationMarker(invitationId)}]}];
  };
  assert.equal((await sessions.discover(args)).identified, false);
  role = 'user';
  const found = await sessions.discover(args);
  assert.equal(found.sessionId, input.sessionId);
  await sessions.bind({...found, key:input.key});
  adapter.sessions = () => [session, session];
  assert.equal((await sessions.discover(args)).reason, 'ambiguous_invitation');
  adapter.sessions = () => new Promise(() => {});
  const timeout = await open({readTimeoutMs:20}).discover(args);
  assert.equal(timeout.identified, false);
  assert.match(timeout.checks[0].error, /timed out/);
});

test('only an exact user marker settles a lost acknowledgement, including after restart', async t => {
  const {adapter, open, sessions, sent} = fixture(t);
  await sessions.bind(input);
  adapter.send = (b, text) => { sent.push(text); throw Error('lost reply'); };
  const first = await sessions.wake(input.key, message);
  assert.equal(first.status, 'uncertain');
  await sessions.close();
  const next = open();
  adapter.read = b => info(b, 'idle', [
    ...history(sent[0], 'agentMessage'),
    ...history('[' + first.marker + ':REMINDER:1]'),
    ...history('[' + first.marker + '-other]')
  ]);
  assert.equal((await next.wake(input.key, message)).status, 'uncertain');
  adapter.read = b => info(b, 'active', history(sent[0]));
  assert.equal((await next.wake(input.key, message)).reconciled, true);
  assert.equal((await next.wake(input.key, message)).duplicate, true);
  assert.equal(sent.length, 1);
});

test('busy or definitely rejected deliveries can retry, with no background sends', async t => {
  const {adapter, sessions, sent} = fixture(t);
  await sessions.bind(input);
  for (const state of ['unknown', 'active', 'busy']) {
    adapter.read = b => info(b, state);
    assert.equal((await sessions.wake(input.key, message)).status, 'pending');
  }
  assert.equal(sent.length, 0);
  adapter.read = b => info(b);
  const send = adapter.send;
  adapter.send = () => { throw Object.assign(Error('busy'), {safeToRetry:true}); };
  assert.equal((await sessions.wake(input.key, message)).status, 'pending');
  adapter.send = send;
  assert.equal((await sessions.wake(input.key, message)).status, 'sent');
  assert.equal(sent.length, 1);
  adapter.send = () => ({delivered:false});
  assert.equal((await sessions.wake(input.key, {...message, id:'negative'})).status, 'uncertain');
});

test('a hung host times out and a late preflight can no longer send', async t => {
  const {adapter, sessions} = fixture(t, {readTimeoutMs:20, sendTimeoutMs:20});
  await sessions.bind(input);
  adapter.read = () => new Promise(() => {});
  await assert.rejects(sessions.wake(input.key, message), /Host read timed out/);
  adapter.read = b => info(b);
  let attempts = 0, check;
  adapter.send = b => {
    attempts++;
    check = b.canSend;
    return new Promise(() => {});
  };
  const result = await sessions.wake(input.key, message);
  assert.equal(result.status, 'uncertain');
  assert.match(result.error, /Host send timed out/);
  assert.equal(check(), false);
  assert.equal((await sessions.wake(input.key, message)).status, 'uncertain');
  assert.equal(attempts, 1);
});

test('different messages cannot both use the same idle window on one binding', async t => {
  const {sessions, adapter, sent} = fixture(t);
  await sessions.bind(input);
  const resume = Promise.withResolvers();
  adapter.read = async b => { await resume.promise; return info(b); };
  const first = sessions.wake(input.key, message);
  const second = {...message, id:'another'};
  assert.equal((await sessions.wake(input.key, second)).reason, 'in_flight');
  resume.resolve();
  assert.equal((await first).status, 'sent');
  assert.equal(sent.length, 1);
  assert.equal((await sessions.wake(input.key, second)).status, 'sent');
  assert.equal(sent.length, 2);
});

test('unbind/rebind during a read or verification invalidates the original operation', async t => {
  const {adapter, sessions, sent} = fixture(t);
  await sessions.bind(input);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  adapter.read = async b => { started.resolve(); await resume.promise; return info(b); };
  const result = sessions.wake(input.key, message);
  await started.promise;
  sessions.unbind(input.key);
  await sessions.bind(input);
  resume.resolve();
  assert.equal((await result).status, 'cancelled');
  assert.equal(sent.length, 0);

  const verified = Promise.withResolvers(), proceed = Promise.withResolvers();
  adapter.verify = async b => { verified.resolve(); await proceed.promise; return info(b); };
  const stale = sessions.bind(input);
  await verified.promise;
  sessions.unbind(input.key);
  adapter.verify = b => info(b);
  await sessions.bind({...input, sessionId:'new'});
  proceed.resolve();
  await assert.rejects(stale, /changed during verification/);
  assert.equal(sessions.getBinding(input.key).sessionId, 'new');
});

test('final adapter preflight checks registration and close drains outstanding calls exactly once', async t => {
  const {adapter, sessions} = fixture(t);
  await sessions.bind(input);
  let closed = 0;
  adapter.close = () => { closed++; };
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  adapter.send = async b => {
    started.resolve();
    await resume.promise;
    if (!b.canSend()) throw Object.assign(Error('cancelled'), {safeToRetry:true});
    assert.fail('revoked transport should not start');
  };
  const result = sessions.wake(input.key, message);
  await started.promise;
  const closing = sessions.close();
  assert.equal(closed, 0);
  resume.resolve();
  assert.equal((await result).status, 'pending');
  await closing;
  await sessions.close();
  assert.equal(closed, 1);
  await assert.rejects(sessions.wake(input.key, message), /closed/);
});

test('a receipt write failure leaves a durable reservation for reconciliation', async t => {
  const {sessions, adapter, store, open, sent} = fixture(t);
  await sessions.bind(input);
  const save = store.save;
  store.save = state => {
    if (Object.values(state.deliveries)[0].status === 'sent') throw Error('disk unavailable');
    save(state);
  };
  await assert.rejects(sessions.wake(input.key, message), /disk unavailable/);
  assert.equal(Object.values(store.load().deliveries)[0].status, 'sending');
  store.save = save;
  const restored = open();
  assert.equal((await restored.wake(input.key, message)).status, 'uncertain');
  adapter.read = b => info(b, 'idle', history(sent[0]));
  assert.equal((await restored.wake(input.key, message)).status, 'sent');
  assert.equal(sent.length, 1);
});

test('automatic repair is opt-in and a restart does not prove a lost reply is safe to replay', async t => {
  const {sessions, adapter, open} = fixture(t);
  let repairs = 0, sends = 0;
  adapter.repairBridge = () => { repairs++; return {attempted:true}; };
  adapter.send = () => {
    sends++;
    throw Object.assign(Error('lost reply'), {restartable:true});
  };
  await sessions.bind(input);
  assert.equal((await sessions.wake(input.key, message)).status, 'uncertain');
  assert.equal(repairs, 0);
  const enabled = open({autoRepair:true});
  const second = {...message, id:'different'};
  assert.equal((await enabled.wake(input.key, second)).status, 'uncertain');
  assert.equal((await enabled.wake(input.key, second)).status, 'uncertain');
  assert.equal(repairs, 1);
  assert.equal(sends, 2);
});

test('Codex discovers only the receiving rollout with a matching user invitation', async t => {
  const home = directory(t), sessionId = randomUUID(), invitationId = randomUUID(), turnId = randomUUID();
  const logs = path.join(home, 'sessions');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, sessionId + '.jsonl'), [
    JSON.stringify({type:'session_meta', payload:{id:sessionId, cwd:workspace}}),
    JSON.stringify({type:'turn_context', payload:{turn_id:turnId}})
  ].join('\n'));
  const {WakeProviders} = require('../packages/session-wake');
  let type = 'agentMessage', sends = 0;
  const adapters = new WakeProviders({codex:{
    env:{CODEX_HOME:home, CODEX_THREAD_ID:sessionId},
    rpcImpl:async (pipe, {params}) => {
      assert.equal(pipe, 'mock');
      assert.equal(params.threadId, sessionId);
      assert.equal(params.turnId, turnId);
      const sending = params.tool === 'send_message_to_thread';
      if (sending) sends++;
      const value = sending ? {ok:true} : info({threadId:sessionId}, 'idle', history(invitationMarker(invitationId), type));
      return {result:{success:true, contentItems:[{type:'inputText', text:JSON.stringify(value)}]}};
    }
  }});
  adapters.forProvider('codex').pipe = 'mock';
  const {sessions} = fixture(t, {adapters});
  const args = {provider:'codex', workspace, invitationId};
  assert.equal((await sessions.discover(args)).identified, false);
  type = 'userMessage';
  assert.equal((await sessions.discover({...args, workspace:path.dirname(workspace)})).identified, false);
  const found = await sessions.discover(args);
  assert.equal(found.sessionId, sessionId);
  assert.equal((await sessions.bind({...found, key:'local'})).turnId, turnId);
  assert.equal((await sessions.wake('local', message)).status, 'sent');
  assert.equal(sends, 1);
});

test('Qoder discovery pins the matching bridge and refuses a conflicting workspace', async t => {
  const home = directory(t), configDir = path.join(home, '.qoder'), invitationId = randomUUID();
  const descriptorPath = path.join(configDir, 'task-dispatch-bridge.json');
  const invitations = path.join(configDir, 'task-dispatch-invitations');
  fs.mkdirSync(invitations, {recursive:true});
  fs.writeFileSync(path.join(invitations, invitationId + '.json'), JSON.stringify({
    version:1, sessionId:input.sessionId, invitationId, workspace, createdAt:new Date().toISOString()
  }));
  fs.writeFileSync(descriptorPath, JSON.stringify({version:1, token:'b'.repeat(64), pid:process.pid, baseUrl:'http://127.0.0.1:12345'}));
  let hostDirectory = workspace, posts = 0;
  const options = {home, env:{}, descriptorPath:path.join(home, 'wrong.json'), fetch:async (url, request) => {
    assert.equal(new URL(url).port, '12345');
    if (request.method === 'POST') posts++;
    return Response.json({sessionId:input.sessionId, workspace:hostDirectory, runtimeState:'idle', accepted:true});
  }};
  const {sessions, store} = fixture(t, {adapters:undefined, providerOptions:{qoder:options}});
  const found = await sessions.discover({workspace, provider:'qodercn', invitationId});
  assert.equal(found.descriptorPath, descriptorPath);
  await sessions.bind({...found, key:'local'});
  assert.equal((await sessions.wake('local', message)).status, 'sent');
  assert.equal(JSON.stringify(store.load()).includes('b'.repeat(64)), false);
  hostDirectory = path.dirname(workspace);
  await assert.rejects(sessions.wake('local', {...message, id:'next'}), /workspace mismatch/);
  assert.equal(posts, 1);
});

test('MiMo verifies the session directory again after its final async session listing', async t => {
  const {MimoWake} = require('../packages/session-wake/adapters/mimo-wake.cjs');
  const adapter = new MimoWake();
  let posted = 0;
  adapter.json = async () => [{id:input.sessionId, directory:path.dirname(workspace)}];
  adapter.request = () => { posted++; };
  await assert.rejects(adapter.send({workspace, threadId:input.sessionId, model:'a/b'}, 'test'),
    e => e.safeToRetry && /workspace changed/.test(e.message));
  assert.equal(posted, 0);
});
