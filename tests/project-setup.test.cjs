'use strict';
const {registerDesktop}=require('./service-fixture.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { atomic } = require('../runtime/core/storage.cjs');
const { projectDataRoot } = require('../runtime/core/data-root.cjs');
const { request } = require('../runtime/wizard.cjs');
const { call } = require('../runtime/desktop-client.cjs');
const setup = require('../runtime/core/project-setup.cjs');
const client = path.resolve(__dirname, '../runtime/desktop-client.cjs');

async function fixture(t, { cold = false, workspaceName = '中文 project' } = {}) {
  fs.mkdirSync(path.resolve('tmp'), { recursive: true });
  const temp = fs.mkdtempSync(path.resolve('tmp/web-project-')), workspace = path.join(temp, workspaceName), root = projectDataRoot(workspace);
  fs.mkdirSync(workspace);
  let target, catalog, verifies = 0, sends = [];
  t.after(async () => {
    if (catalog) await catalog.close();
    if (target) await target.close();
    else if (fs.existsSync(path.join(root, 'endpoint.json'))) {
      await request(root, { action: 'stop' });
      const deadline = Date.now() + 8000;
      while (fs.existsSync(path.join(root, 'service.lock')) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(fs.existsSync(path.join(root, 'service.lock')), false);
    }
    fs.rmSync(temp, { recursive: true, force: true });
  });
  if (!cold) {
    atomic(path.join(root, 'config.json'), { version: 1, maxConcurrent: 1 });
    const adapter = { resolveTurn: async () => 'real-test-turn',
      read: async binding => ({ thread: { id: binding.threadId, cwd: workspace, status: { type: 'idle' } }, turns: [] }),
      verify: async binding => { verifies++; return adapter.read(binding); },
      send: async (_binding, message) => { sends.push(message); return {}; } };
    target = await require('./service-fixture.cjs').serve(root, { wakeAdapter: { forProvider: () => adapter } });
  }
  catalog = await require('../runtime/catalog-console.cjs').serve({ registryOptions: { file: path.join(temp, 'registry.json'), home: path.join(temp, 'home') } });
  const url = `http://127.0.0.1:${catalog.port}`;
  const login = await fetch(url + '/catalog/login', { method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: new URL(catalog.createTicket()).hash.slice(8) }) });
  const cookie = login.headers.get('set-cookie').split(';')[0], csrf = (await login.json()).csrf;
  const input = { commandId: crypto.randomUUID(), workspace, title: '制作存档功能', objective: '支持中文存档名称\n重启后仍可读取', workers: [
    { workerId: 'strong', capability: 'strong', responsibilities: '存档核心接口' },
    { workerId: 'economy', capability: 'economy', responsibilities: '界面与检查' } ] };
  const api = (route, payload, headers = {}) => fetch(url + '/catalog/api/' + route, { method: payload ? 'POST' : 'GET', headers: { Cookie: cookie, ...(payload ? { Origin: url, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' } : {}), ...headers }, ...(payload ? { body: JSON.stringify(payload) } : {}) });
  async function create() { const response = await api('projects', input), value = await response.json(); assert.equal(response.status, 200, JSON.stringify(value)); return value; }
  return { temp, workspace, root, target, catalog, url, api, create, input, verifies: () => verifies, sends, cookie };
}

test('Web creation validates the entire form before writing and requires browser authentication/CSRF', async t => {
  const x = await fixture(t, { cold: true });
  assert.equal((await fetch(x.url + '/catalog/api/projects', { method: 'POST', body: JSON.stringify(x.input) })).status, 401);
  assert.equal((await x.api('projects', x.input, { 'X-CSRF-Token': 'wrong' })).status, 403);
  for (const change of [{ workspace: 'relative/path' }, { title: '' }, { objective: 'x'.repeat(12001) }, { workers: [] }, { workers: [x.input.workers[0], x.input.workers[0]] }, { workers: [{ ...x.input.workers[0], capability: 'bad label' }] }]) {
    assert.equal((await x.api('projects', { ...x.input, ...change })).status, 400);
    assert.equal(fs.existsSync(x.root), false);
  }
  const created = await x.create();
  const state = await request(x.root);
  assert.equal(state.projects[created.projectId].startup.state, 'waiting');
  assert.deepEqual(state.projects[created.projectId].tasks, {});
  assert.deepEqual(state.projects[created.projectId].staffing.workers, x.input.workers);
  assert.match(fs.readFileSync(path.join(x.workspace, '.task-dispatch/.gitignore'), 'utf8'), /runtime\//);
});

test('concurrent Web creation is durable and idempotent, while conflicting requests preserve the original', async t => {
  const x = await fixture(t);
  const started = performance.now();
  const values = await Promise.all([x.create(), x.create(), x.create()]);
  t.diagnostic(`三个并发创建请求共 ${(performance.now() - started).toFixed(0)} ms`);
  assert.equal(new Set(values.map(v => v.projectId)).size, 1);
  assert.equal(values.filter(v => v.duplicate).length, 2);
  const list = await (await x.api('projects')).json(); assert.equal(list.projects.length, 1); assert.equal(list.projects[0].title, path.basename(x.workspace));
  assert.equal(Object.keys(x.target.store.state.projects).length, 1);
  const before = structuredClone(x.target.store.state.projects[values[0].projectId]);
  assert.equal((await x.api('projects', { ...x.input, title: 'conflict' })).status, 400);
  assert.deepEqual(x.target.store.state.projects[values[0].projectId], before);
  assert.equal((await x.create()).duplicate, true);
  const added = await (await x.api('projects', { ...x.input, commandId: crypto.randomUUID(), title: '新增目标' })).json();
  assert.equal(added.projectId, values[0].projectId); assert.notEqual(added.goalId, values[0].goalId);
  assert.equal(Object.keys(x.target.store.state.projects[added.projectId].goals).length, 2);
  assert.deepEqual(x.target.store.state.projects[added.projectId].goals[values[0].goalId], before.goals[values[0].goalId]);
});

test('each member has stable platform-specific initial invitations; reads never expose role credentials', async t => {
  const x = await fixture(t), created = await x.create(), prefix = `p/${created.key}/`;
  const snapshot = await (await x.api(prefix + 'overview')).json(), p = snapshot.projects.find(p => p.id === created.projectId);
  assert.equal(p.team.total, 4); assert.equal(p.team.ready, 0); assert.equal(p.team.canStart, false);
  const ids = new Set();
  for (const member of p.team.members) {
    const route = prefix + 'join-invite?' + new URLSearchParams({ projectId: p.id, binding: member.binding });
    const invite = await (await x.api(route)).json(), again = await (await x.api(route)).json();
    assert.equal(invite.invitationId, again.invitationId); ids.add(invite.invitationId);
    assert.equal(invite.operation, 'connect'); assert.equal(invite.kind, 'join');
    assert.doesNotMatch(JSON.stringify(invite), /tokenHash|"token"|rebind --/);
    for (const variant of invite.platforms) {
      assert.match(variant.text, /node '.+desktop-client\.cjs' connect --provider/);
      assert.ok(variant.commandTemplate.includes(`--join-invitation ${invite.invitationId}`));
      assert.ok(variant.commandTemplate.includes(`--workspace '${x.workspace}'`));
      if (variant.provider === 'codex') assert.doesNotMatch(variant.commandTemplate, /--session-id|--invitation-id/);
      if (variant.provider === 'qoder') assert.match(variant.commandTemplate, /--invitation-id/);
      if (variant.provider === 'mimo') assert.match(variant.commandTemplate, /--session-id/);
    }
  }
  assert.equal(ids.size, 4);
  assert.equal((await x.api(prefix + 'join-invite?projectId=' + p.id + '&binding=absent')).status, 400);
  assert.equal((await fetch(x.url + '/catalog/api/' + prefix + 'join-invite?projectId=' + p.id + '&binding=brain')).status, 401);
  assert.equal(x.verifies(), 0); assert.equal(x.sends.length, 0);
});

test('chunked UTF-8 form submission preserves Chinese characters across network chunks', async t => {
  const x = await fixture(t), input = { ...x.input, objective: '中文目标和验收条件' }, bytes = Buffer.from(JSON.stringify(input));
  const cut = bytes.indexOf(Buffer.from(input.objective)) + 1;
  const result = await new Promise((resolve, reject) => {
    const req = require('node:http').request(x.url + '/catalog/api/projects', { method: 'POST', headers: { Cookie: x.cookie, Origin: x.url, 'X-CSRF-Token': 'unused', 'Content-Type': 'application/json' } });
    // Resolve the browser CSRF token through its authenticated session first.
    x.api('session').then(r => r.json()).then(session => {
      req.setHeader('X-CSRF-Token', session.csrf);
      req.on('error', reject); req.on('response', res => { const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, value: JSON.parse(Buffer.concat(chunks)) })); });
      req.write(bytes.subarray(0, cut)); setTimeout(() => req.end(bytes.subarray(cut)), 20);
    }).catch(reject);
  });
  assert.equal(result.status, 200);
  assert.equal(x.target.store.state.projects[result.value.projectId].objective, input.objective);
});

test('a copied PowerShell invitation runs safely from paths containing apostrophes and dollar expressions', { skip: process.platform !== 'win32' }, async t => {
  const x = await fixture(t, { workspaceName: "中文 project's $()" }), created = await x.create();
  const p = x.target.store.state.projects[created.projectId];
  const invitation = setup.invitation(x.target.admin.desktop, p, x.root, 'brain');
  const command = invitation.platforms.find(v => v.provider === 'codex').text.split('\n').find(line => line.startsWith('node '));
  const output = JSON.parse((await execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command + ' --session-id shell-test-session'], { cwd: x.workspace, windowsHide: true })).stdout);
  assert.equal(output.parked, true); assert.equal(output.projectId, created.projectId); assert.equal(x.verifies(), 1);
});

async function connectAll(x, created, { withoutDesigner = false } = {}) {
  const p = x.target.store.state.projects[created.projectId];
  const specifications = setup.team(x.target.admin.desktop, p).members.filter(member => !withoutDesigner || member.role !== 'ui_reviewer');
  const run = (member, session = member.binding, withoutInvitation = false) => execFile(process.execPath, [client, 'connect', '--provider', 'codex', '--role', member.role,
    '--session-id', session, '--workspace', x.workspace, '--data', x.root, ...(withoutInvitation ? [] : ['--join-invitation', p.webSetup.invitations[member.binding]]),
    ...(member.role === 'worker' ? ['--worker-id', member.workerId, '--capability', member.capability] : [])], { cwd: x.workspace, windowsHide: true });
  const started = performance.now(), outputs = await Promise.all(specifications.map(async member => JSON.parse((await run(member)).stdout)));
  return { specifications, outputs, run, elapsed: performance.now() - started };
}

test('UI review is opt-in and older combined settings cannot create a UI invitation',async t=>{
  const x=await fixture(t);
  delete x.input.workers;
  const created=await x.create(), p=()=>x.target.store.state.projects[created.projectId],desktop=x.target.admin.desktop;
  const team=()=>setup.team(desktop,p());
  assert.equal(team().uiReviewMode,'disabled');
  assert.deepEqual(team().members.map(m=>m.role),['brain','reviewer','worker']);
  assert.equal(team().members.find(m=>m.role==='reviewer').responsibilities,'功能与代码初审');
  assert.doesNotMatch(JSON.stringify(setup.invitation(desktop,p(),x.root,'reviewer')),/兼任|UI 审核/);
  assert.equal(setup.joinId(p(),'ui_reviewer'),null);
  assert.throws(()=>desktop.attach({workspace:x.workspace,role:'ui_reviewer',clientId:'new-designer',token:'a'.repeat(64)}),/启用/);
  x.input.uiReviewMode='combined';
  assert.equal((await x.create()).goalId,created.goalId);
  const workers=p().staffing.workers;
  setup.configureTeam(desktop,p().id,workers,'independent');
  const invite=setup.joinId(p(),'ui_reviewer');
  assert.ok(invite);
  assert.equal(team().total,4);
  setup.configureTeam(desktop,p().id,workers,'disabled');
  assert.equal(team().total,3);
  assert.equal(setup.joinId(p(),'ui_reviewer'),null);
  assert.throws(()=>desktop.attach({workspace:x.workspace,role:'ui_reviewer',clientId:'new-designer',token:'a'.repeat(64),joinInvitationId:invite}),/首次接入邀请无效/);
  setup.configureTeam(desktop,p().id,workers,'independent');
  assert.notEqual(setup.joinId(p(),'ui_reviewer'),invite);
  setup.configureTeam(desktop,p().id,workers,'combined');
  assert.equal(team().uiReviewMode,'disabled');
  assert.equal(team().total,3);
  assert.throws(()=>setup.configureTeam(desktop,p().id,workers,'other'),/未知 UI 审核模式/);
});

test('optional UI specialist joins via managed invitations and is not a startup dependency', async t => {
  const x=await fixture(t);
  x.input.uiReviewMode='independent';
  const created=await x.create();
  const p=()=>x.target.store.state.projects[created.projectId],desktop=x.target.admin.desktop;
  const invitation=setup.invitation(desktop,p(),x.root,'ui_reviewer');
  assert.match(JSON.stringify(invitation),/--role ui_reviewer/);
  const peers=await connectAll(x,created);
  const designer=peers.outputs.find(v=>v.role==='ui_reviewer');
  assert.equal(designer.parked,true);
  const designerId=desktop.authenticate(JSON.parse(fs.readFileSync(designer.credential,'utf8')).token);
  assert.equal(designerId.role,'ui_reviewer');
  assert.equal(desktop.status(designerId).workers.length,x.input.workers.length);
  const brain=desktop.authenticate(JSON.parse(fs.readFileSync(peers.outputs[0].credential,'utf8')).token);
  assert.throws(()=>setup.configureTeam(desktop,p().id,x.input.workers,'disabled'),/先解绑/);
  desktop.detach(brain,undefined,'ui_reviewer');
  const team=setup.team(desktop,p());
  assert.equal(team.uiReviewMode,'independent');
  assert.equal(team.requiredReady,true);
  assert.equal(team.canStart,true);
  assert.equal(team.ready,team.total-1);
  setup.configureTeam(desktop,p().id,x.input.workers,'disabled');
  assert.equal(setup.team(desktop,p()).uiReviewMode,'disabled');
  assert.equal(setup.joinId(p(),'ui_reviewer'),null);
  assert.throws(()=>setup.invitation(desktop,p(),x.root,'ui_reviewer'),/成员不在当前配置中/);
  assert.equal(setup.team(desktop,p()).total,team.total-1);
});

async function waitingDesignReview(t,withoutDesigner=false) {
  const x=await fixture(t);
  delete x.input.workers;
  x.input.uiReviewMode='independent';
  const created=await x.create(),prefix='p/'+created.key+'/',desktop=x.target.admin.desktop;
  const p=()=>x.target.store.state.projects[created.projectId],peers=await connectAll(x,created,{withoutDesigner});
  const identity=role=>desktop.authenticate(JSON.parse(fs.readFileSync(peers.outputs.find(r=>r.role===role).credential,'utf8')).token);
  const brain=identity('brain'),reviewer=identity('reviewer'),worker=identity('worker');
  const overview=async()=> (await x.api(prefix+'overview')).json();
  async function command(action,extra={}) {
    const {instanceId,revision}=await overview();
    return {commandId:crypto.randomUUID(),instanceId,revision,projectId:p().id,action,confirmed:true,...extra};
  }
  const post=async input=>(await x.api(prefix+'commands',input)).json();
  const designer=p().bindings.ui_reviewer;
  const invitation=p().webSetup.invitations.ui_reviewer;
  if (!withoutDesigner) assert.equal((await post(await command('detach',{binding:'ui_reviewer',clientId:designer.clientId}))).ok,true);
  assert.equal(p().uiReviewMode,'independent');
  assert.equal((await post(await command('start-goal',{goalId:created.goalId}))).ok,true);
  await x.target.monitor.wake.run();
  const plan=desktop.claim(brain);
  assert.match(plan.prompt,/uiReviewRequired/);
  desktop.plan(brain,{id:'A',title:'背包',instructions:'实现背包',acceptance:'可浏览物品',allowedPaths:['view.txt'],workerId:'default',requiredCapability:'general',uiReviewRequired:true});
  require('../runtime/core/stage-review.cjs').register(desktop,brain,{roundId:'R',stageId:'S',milestone:'背包',acceptance:'可浏览',members:[{taskId:'A'}]});
  const drain=async()=>{
    await Promise.all([...desktop.d.active.values()].map(item=>item.promise));
    await x.target.monitor.wake.run();
  };
  await drain();
  const w=desktop.claim(worker);
  fs.writeFileSync(path.join(x.workspace,'view.txt'),'背包');
  desktop.submit(worker,{taskId:'A',attemptId:w.attemptId,result:{projectId:p().id,taskId:'A',role:'worker',attemptId:w.attemptId,status:'submitted',checks:[],unverified:[],summary:'完成'}});
  await drain();
  const r=desktop.claim(reviewer);
  desktop.submit(reviewer,{taskId:'A',attemptId:r.attemptId,result:{projectId:p().id,taskId:'A',role:'reviewer',attemptId:r.attemptId,artifactId:r.artifactId,verdict:'pass',findings:[],summary:'功能通过'}});
  await drain();
  const waiting=(await overview()).projects.find(item=>item.id===p().id);
  assert.equal(waiting.team.canConfigure,false);
  assert.equal(waiting.uiReview.pending.waitingForDesigner,true);
  assert.ok(waiting.alerts.some(a=>a.code==='ui_waiting'));
  assert.equal(desktop.claim(brain),null);
  return {x,p,desktop,brain,worker,reviewer,drain,post,command,invitation,peers};
}

test('a late Web designer receives the pending version on connect and handles both reviews',async t=>{
  const {x,p,desktop,brain,reviewer,drain,peers}=await waitingDesignReview(t,true);
  const member=setup.team(desktop,p()).members.find(m=>m.role==='ui_reviewer');
  assert.equal(member.connected,false);
  const pending=p().uiJob;
  const joined=JSON.parse((await peers.run(member,'late-designer')).stdout);
  assert.equal(joined.job?.attemptId,pending.id,JSON.stringify([joined.nextAction,joined.job?.kind]));
  assert.equal(joined.job.artifactId,pending.artifactId);
  assert.equal(joined.job.role,'ui_reviewer');
  const identity=desktop.authenticate(JSON.parse(fs.readFileSync(joined.credential,'utf8')).token);
  function approve(job) {
    const {taskId,attemptId,projectId,artifactId,role}=job;
    return desktop.submit(identity,{taskId,attemptId,result:{projectId,taskId,attemptId,role,artifactId,verdict:'pass',summary:'界面通过',evidence:['背包 1280×720']}});
  }
  assert.equal(approve(joined.job).ok,true);
  await drain();
  assert.equal(desktop.claim(reviewer),null);
  assert.equal(desktop.claim(brain),null);
  const composite=desktop.claim(identity);
  assert.equal(composite.scope,'stage');
  assert.equal(approve(composite).ok,true);
  await drain();
  const stage=desktop.claim(brain);
  assert.equal(stage.kind,'stage_review');
  require('../runtime/core/stage-review.cjs').submit(desktop,brain,{roundId:stage.roundId,attemptId:stage.attemptId,result:require('./stage-fixture.cjs').finalResult(stage)});
  assert.equal(p().tasks.A.state,'accepted');
  assert.equal(p().turns,5);
});

test('operator can cancel the missing designer during an active Web goal without touching required peers',async t=>{
  const {x,p,desktop,brain,worker,reviewer,drain,post,command,invitation}=await waitingDesignReview(t);
  const blocked=await post(await command('disable-ui-review',{confirmed:false}));
  assert.match(blocked.error,/确认/);
  assert.ok(p().uiJob);
  const cancel=await command('disable-ui-review');
  assert.equal((await post(cancel)).ok,true);
  assert.equal((await post(cancel)).duplicate,true);
  await drain();
  assert.equal(p().uiReviewMode,'disabled');
  assert.equal(p().uiJob,undefined);
  assert.equal(setup.joinId(p(),'ui_reviewer'),null);
  assert.throws(()=>desktop.attach({workspace:x.workspace,role:'ui_reviewer',clientId:'late-designer',token:'a'.repeat(64),joinInvitationId:invitation}),/首次接入邀请无效/);
  for (const peer of [brain,worker,reviewer]) assert.equal(desktop.assertBinding(peer).clientId,peer.clientId);
  assert.equal(p().turns,3);
  const stage=desktop.claim(brain);
  assert.equal(stage.kind,'stage_review');
  require('../runtime/core/stage-review.cjs').submit(desktop,brain,{roundId:stage.roundId,attemptId:stage.attemptId,result:require('./stage-fixture.cjs').finalResult(stage)});
  assert.equal(p().tasks.A.state,'accepted');
});

test('members connect in parallel with one identity verification each, park automatically, and initial invites cannot replace an owner', async t => {
  const x = await fixture(t); x.input.startMode = 'manual';
  const created = await x.create(), peers = await connectAll(x, created);
  t.diagnostic(`四个成员并行 connect 共 ${peers.elapsed.toFixed(0)} ms；每个成员只核验一次宿主身份`);
  for (const output of peers.outputs) { assert.equal(output.parked, true); assert.equal(output.nextAction, 'standby'); assert.equal(output.peerSetupManagedBy, 'web'); }
  assert.deepEqual(peers.outputs[0].brief, { goalId: created.goalId, title: x.input.title, objective: x.input.objective });
  assert.equal(peers.outputs[0].reviewerInvite, undefined); assert.equal(peers.outputs[0].workerInvites, undefined);
  assert.equal(x.verifies(), 4); assert.equal(x.sends.length, 0);
  const desktop = x.target.admin.desktop, p = x.target.store.state.projects[created.projectId];
  assert.equal(setup.team(desktop, p).canStart, true); assert.equal(p.startup.state, 'waiting'); assert.deepEqual(p.tasks, {});
  const worker = peers.specifications[2], owner = p.bindings[worker.binding].clientId;
  await assert.rejects(peers.run(worker, 'other-worker-session'), /首次邀请不能替换/);
  await assert.rejects(peers.run(worker, 'another-direct-session', true), /rebind 或管理端改绑/);
  assert.equal(x.target.store.state.projects[p.id].bindings[worker.binding].clientId, owner);
  assert.equal(JSON.parse((await peers.run(worker)).stdout).parked, true);
  assert.equal(x.verifies(), 4);
});

test('a saved Web goal starts once with explicit authorization and survives service restart', async t => {
  const x = await fixture(t); x.input.startMode = 'manual';
  const created = await x.create(), prefix = `p/${created.key}/`, desktop = x.target.admin.desktop;
  async function start(extra = {}) {
    const overview = await (await x.api(prefix + 'overview')).json();
    return x.api(prefix + 'commands', { commandId: crypto.randomUUID(), instanceId: overview.instanceId, revision: overview.revision, projectId: created.projectId, goalId: created.goalId, action: 'start-goal', confirmed: true, ...extra });
  }
  assert.equal((await start({ confirmed: false })).status, 400);
  const premature = await (await start()).json(); assert.equal(premature.ok, false); assert.match(premature.error, /必需成员就绪/);
  assert.equal(x.target.store.state.projects[created.projectId].startup.state, 'waiting');
  // CLI connection is covered above. Exercise startup through the real HTTP protocol here.
  const credentials = await Promise.all(setup.team(desktop, x.target.store.state.projects[created.projectId]).members.map(async member => {
    const credential = await registerDesktop(x.root,{ workspace: x.workspace, role: member.role, workerId: member.workerId,
      capabilities: member.capability ? [member.capability] : [], clientId: crypto.randomUUID(), token: crypto.randomBytes(32).toString('hex'), sessionId: member.binding,
      joinInvitationId: setup.joinId(x.target.store.state.projects[created.projectId], member.binding) });
    await call(x.root, credential, { action: 'resume', provider: 'codex' });
    await call(x.root, credential, { action: 'park' });
    return credential;
  }));
  assert.equal((await start({ confirmed: false })).status, 400);
  const overview = await (await x.api(prefix + 'overview')).json(), command = { commandId: crypto.randomUUID(), instanceId: overview.instanceId, revision: overview.revision, projectId: created.projectId, goalId: created.goalId, action: 'start-goal', confirmed: true };
  const result = await (await x.api(prefix + 'commands', command)).json(); assert.equal(result.ok, true);
  assert.equal((await (await x.api(prefix + 'commands', command)).json()).duplicate, true);
  const p = x.target.store.state.projects[created.projectId], planningId = p.planning.id;
  assert.equal(p.startup.state, 'started'); assert.equal(p.planning.kind, 'initial');
  await x.target.monitor.wake.run();
  assert.equal(x.sends.length, 1); assert.match(x.sends[0], /Web 管理端确认开始/);
  const credential = credentials[0];
  const job = (await call(x.root, credential, { action: 'claim' })).job;
  assert.equal(job.kind, 'planning'); assert.equal(job.planningId, planningId); assert.deepEqual(job.brief, { goalId: created.goalId, title: x.input.title, objective: x.input.objective }); assert.ok(job.prompt.includes(x.input.objective));
  assert.equal(setup.team(desktop, x.target.store.state.projects[p.id]).canStart, false);
  const queued = await (await x.api('projects', { ...x.input, commandId: crypto.randomUUID(), title: '重启后继续', startMode: 'auto' })).json();
  const draft = await (await x.api('projects', { ...x.input, commandId: crypto.randomUUID(), title: '重启后仍只保存' })).json();
  assert.equal(x.target.store.state.projects[p.id].goals[queued.goalId].state, 'draft');
  assert.equal((await (await start({goalId: queued.goalId})).json()).ok, true);
  await x.target.close();
  const restarted = await require('./service-fixture.cjs').serve(x.root, { wakeAdapter: { forProvider: () => ({ read: async () => ({ thread: { status: { type: 'active' } } }) }) } });
  try {
    const restored = restarted.store.state.projects[p.id];
    assert.equal(restored.startup.state, 'started'); assert.equal(restored.planning.id, planningId);
    assert.equal(restored.activeGoalId, created.goalId); assert.deepEqual(restored.goalQueue, [queued.goalId]);
    assert.ok(restored.goals[queued.goalId].startAuthorizedAt); assert.equal(restored.goals[draft.goalId].state, 'draft'); assert.equal(restored.goals[draft.goalId].startAuthorizedAt, null);
  }
  finally { await restarted.close(); }
});

test('default three-member team starts an authorized goal once; appending and repeated starts never reconfigure or wake twice', async t => {
  const x = await fixture(t); delete x.input.workers;
  const created = await x.create(), p = () => x.target.store.state.projects[created.projectId], prefix = `p/${created.key}/`;
  assert.equal(setup.team(x.target.admin.desktop, p()).total, 3); assert.equal(p().goals[created.goalId].state, 'draft');
  await connectAll(x, created); x.target.dispatcher.tick();
  assert.equal(p().activeGoalId, null); assert.equal(p().planning, undefined);
  await x.target.monitor.wake.run(); assert.equal(x.sends.length, 0);
  async function command(action, extra = {}) {
    const snapshot = await (await x.api(prefix + 'overview')).json();
    return (await x.api(prefix + 'commands', { commandId: crypto.randomUUID(), instanceId: snapshot.instanceId, revision: snapshot.revision, projectId: p().id, action, confirmed: true, ...extra })).json();
  }
  assert.equal((await command('pause', {confirmed: false})).error, '必须确认此操作影响');
  assert.equal((await command('pause')).ok, true);
  assert.equal((await command('start-goal', {goalId: created.goalId})).ok, false);
  assert.equal((await command('resume')).ok, true); assert.equal(p().planning, undefined);
  assert.equal((await command('start-goal', {goalId: created.goalId})).ok, true);
  assert.equal(p().activeGoalId, created.goalId); assert.equal(p().planning.goalId, created.goalId);
  await x.target.monitor.wake.run();
  const planningId = p().planning.id, binds = structuredClone(p().bindings);
  for (let i = 0; i < 2; i++) {
    const snapshot = await (await x.api(prefix + 'overview')).json();
    const result = await (await x.api(prefix + 'commands', { commandId: crypto.randomUUID(), instanceId: snapshot.instanceId, revision: snapshot.revision, projectId: p().id, goalId: created.goalId, action: 'start-goal', confirmed: true })).json();
    assert.equal(result.duplicate, true);
  }
  assert.equal((await x.create()).goalId, created.goalId);
  const second = await (await x.api('projects', { ...x.input, commandId: crypto.randomUUID(), title: '稍后执行' })).json();
  assert.equal(p().goals[second.goalId].state, 'draft');
  assert.equal((await command('start-goal', {goalId: second.goalId})).ok, true);
  assert.deepEqual(p().goalQueue, [second.goalId]); assert.equal(p().planning.id, planningId); assert.deepEqual(p().bindings, binds);
  await x.target.monitor.wake.run(); assert.equal(x.sends.length, 1); assert.equal(x.verifies(), 3);
  const snapshot = await (await x.api(prefix + 'overview')).json();
  const cancelled = await (await x.api(prefix + 'commands', { commandId: crypto.randomUUID(), instanceId: snapshot.instanceId, revision: snapshot.revision, projectId: p().id, goalId: second.goalId, action: 'cancel-goal', confirmed: true })).json();
  assert.equal(cancelled.ok, true); assert.equal(p().goals[second.goalId].state, 'cancelled'); assert.deepEqual(p().goalQueue, []);
});
