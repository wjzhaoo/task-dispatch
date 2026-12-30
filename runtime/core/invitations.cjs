'use strict';

// [AI-added] 2026-09-17 09:42
const crypto = require('node:crypto');
const path = require('node:path');
const { instruction: WAIT_GUIDE } = require('./wait-policy.cjs');
const {ROLE_PROVIDERS, WAKE_PROVIDERS, continuationMode} = require('./platforms.cjs');

// [AI-added] 2026-09-17 09:42
const SCHEMA_VERSION = 1;
const DISPATCH_CONTEXT = '本邀请显式使用 $task-dispatch，由 task-dispatch runtime/client 生成，仅用于进入既有协作流程；不要把接入操作当作新的功能或修复请求，不要启动 flow-entry、flow-feature 或 flow-fix，不要另建计划或再次等待用户输入 1。';
const WAKE_GUIDE = '以最外层 nextAction 为准。standby 且明确返回 parked:true 即已待命，结束本回合，不再 status、park 或 resume。收到 job 就处理，缺项只补缺项。';
const SESSION_REQUIREMENTS = Object.freeze({
  dsh: '使用 DSH 宿主提供的真实 --session-id；通过本机 Remote API 验证，沿用会话模型。',
  codearts: '必须使用 CodeArts 宿主提供的当前真实 --session-id；通过独立 Hook bridge 核验，不使用 OpenCode 2.x 数据库或 CLI。',
  antigravity: '显式选择 antigravity 后读取 ANTIGRAVITY_CONVERSATION_ID，并通过 Sidecar 核验原会话及工作区。',
  codex: '显式选择 codex 后可读取当前会话的 CODEX_THREAD_ID。',
  mimo: '必须使用宿主提供的当前真实 --session-id。',
  qoder: '首次连接可使用本邀请的一次性 --invitation-id，由本机提示 Hook 和桥接核实真实会话。',
  opencode: '必须使用宿主提供的当前真实 ses_ 会话 ID；需要 OpenCode 2.x 和 Node.js 22.13+。',
  waitOnly: '其他合法 worker provider 进入 wait，不要求 session ID。'
});
const ROLE_TEMPLATES = Object.freeze({
  worker: Object.freeze({
    operation: 'connect', title: '请使用 task-dispatch 接入执行端。',
    roleGuide: '仅处理本执行员的正式任务，不得自审。换人使用新邀请，不复用旧凭据。'
  }),
  ui_reviewer: Object.freeze({
    operation: 'connect', title: '请作为独立 UI 设计审核员接入 task-dispatch。',
    roleGuide: '负责实现后的单界面和整合版审核。只读查看界面证据、指出严重问题和改进建议，不修改代码。'
  }),
  reviewer: Object.freeze({
    operation: 'connect', title: '请作为独立小脑审核员接入 task-dispatch。',
    roleGuide: '负责功能与代码初审，只读检查候选。替换已有会话须核实后改绑。'
  }),
  brain: Object.freeze({
    operation: 'rebind', title: '请接替 task-dispatch 大脑。',
    roleGuide: '凭据由服务创建，等待旧端在途审核结算后自动换绑；不要重复审核或修改业务代码。若旧 brain 已永久不可用，必须先让用户明确确认旧会话及其后台任务均已停止，之后才可在 rebind 命令追加 --recover --confirmed-stopped；该模式会撤销旧凭据并接管原 brain attempt，禁止模型自行确认。大脑负责规划、派发和审核。setup-peers 时只补缺席成员。'
  })
});

// [AI-added] 2026-09-21: Each host resolves its real session differently, so a managed
// rebind ships one copyable prompt per platform instead of a single hand-edited template.
const REBIND_PLATFORMS = Object.freeze({
  dsh: Object.freeze({ label: 'DSH', sessionIdRequired: true, hint: '使用 DeepSeek Harness 当前真实 --session-id；缺失时用 discover-session --provider dsh --invitation-id <本邀请标识> 只读核实。DSH Desktop 必须运行；服务使用 DSH_WEB_URL 或在 Windows 自动发现当前端口，并从 DSH_HOME（默认 ~/.dsh）读取本机鉴权。沿用原会话模型，不传 --model。' }),
  codearts: Object.freeze({ label: 'CodeArts', sessionIdRequired: true, hint: '使用当前 CodeArts 真实会话 ID，填写 --session-id；缺失时用 discover-session --provider codearts --invitation-id <本邀请标识> 只读核实。需要已运行的 CodeArts Hook bridge。CodeArts 与 OpenCode 2.x 是独立平台，不要改传 opencode；省略 --model 沿用原会话模型。' }),
  antigravity: Object.freeze({ label: 'Antigravity（反重力）', sessionIdRequired: false, hint: '在 Antigravity App 中启用 task-dispatch Sidecar。客户端读取本会话的 ANTIGRAVITY_CONVERSATION_ID，缺失时追加 --session-id <当前会话 UUID>。' }),
  codex: Object.freeze({ label: 'Codex', sessionIdRequired: false, hint: '客户端在显式 --provider codex 后读取本会话的 CODEX_THREAD_ID；读取不到时向用户索取宿主显示的 thread ID 再追加 --session-id。' }),
  mimo: Object.freeze({ label: 'MiMo', sessionIdRequired: true, hint: 'wake 平台必须由宿主提供真实 --session-id：优先复用宿主已提供的真实会话 ID；缺少时再用 discover-session --provider mimo --invitation-id <本邀请标识> 只读定位。本邀请的 --invitation-id 只表示改绑授权，不能替代会话身份。' }),
  qoder: Object.freeze({ label: 'Qoder', sessionIdRequired: false, hint: '先把本提示词发给目标 Qoder 会话，UserPromptSubmit 握手 Hook 记下会话与邀请标识后，只需本邀请的一次性 --invitation-id，由 Hook 与 App Plugin 桥核实真实会话和工作区，不需要人工查 session ID。' }),
  opencode: Object.freeze({ label: 'OpenCode', sessionIdRequired: true, hint: '使用宿主提供的当前真实 ses_ 会话 ID，填写 --session-id。需要 OpenCode 2.x、Node.js 22.13+、可读取的会话数据库和官方 CLI；客户端只核验指定会话及工作目录，不按标题或目录猜测身份。省略 --model 沿用原会话模型。' })
});
const REBIND_ANY_PLATFORM = Object.freeze({ label: '由接收端确认平台', sessionIdRequired: false, hint: '把 <当前真实平台> 换成接收端已确认的 provider，仅在平台信息缺失时询问。会话参数按该平台要求填写。' });
const REBIND_WAIT_PLATFORM = Object.freeze({ label: '其他等待型平台', sessionIdRequired: false, hint: '等待型平台不要求 --session-id，接入后按回执进入 wait；provider 必须是宿主实际平台名，不允许 auto。' });
function rebindPlatformOrder(role) {
  return role === 'worker' ? [...WAKE_PROVIDERS, 'wait'] : [...(ROLE_PROVIDERS[role] || [])];
}

// [AI-added] 2026-09-17 09:42
function providerChoices(role) {
  return role === 'worker' ? [...WAKE_PROVIDERS, '其他合法等待型平台'] : [...ROLE_PROVIDERS[role]];
}

// [AI-added] 2026-09-17 09:42
function requireText(name, value) {
  if (typeof value !== 'string' || !value.trim()) throw Error(`Invitation ${name} is required`);
  return value;
}

// [AI-added] 2026-09-17 09:42
function locations(workspace, dataRoot) {
  return `--workspace ${quotePath(path.resolve(workspace))} --data ${quotePath(path.resolve(dataRoot))}`;
}

function buildCommand({operation, role, workerId, capability, dataRoot, workspace}) {
  if (role === 'worker') {
    const validate = require('./bindings.cjs').workerId;
    validate(workerId);
    if (capability) validate(capability);
  }
  return `${operation} --provider <当前真实平台> --role ${role}${role === 'worker' ? ` --worker-id ${workerId}${capability ? ` --capability ${capability}` : ''}` : ''} ${locations(workspace,dataRoot)} --compact`;
}

// [AI-added] 2026-09-17 09:42
function buildInvitation({role, workspace, dataRoot, clientPath, referencePath, workerId, capability, invitationId = crypto.randomUUID()}) {
  const template = ROLE_TEMPLATES[role];
  if (!template) throw Error('Invitation role must be brain, reviewer or worker');
  requireText('workspace', workspace); requireText('dataRoot', dataRoot); requireText('clientPath', clientPath); requireText('referencePath', referencePath);
  if (role === 'worker') requireText('workerId', workerId);
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(invitationId)) throw Error('Invitation invitationId must be a UUID v4');
  const options = providerChoices(role), operation = template.operation;
  const commandTemplate = buildCommand({operation, role, workerId, capability, dataRoot, workspace})+` --invitation-id ${invitationId}`;
  const platformGuide = `发送邀请的大脑不得代问或猜测平台。接收端将 <当前真实平台> 替换为已确认的 provider，不重复询问，仅缺少平台信息时询问（${options.join(' / ')}）。Codex 和 Antigravity 自动读取当前会话，Qoder 使用本邀请握手，其他 wake 平台补充宿主真实 --session-id。禁止猜测身份或展示令牌。`;
  const check = capability ? `核对本端符合 ${capability} 能力，不符则停止。` : '';
  const text = [`[TASK-DISPATCH-INVITE:${invitationId}] ${DISPATCH_CONTEXT}`, template.title + check + platformGuide,
    `node ${quotePath(path.resolve(clientPath))} ${commandTemplate}`, template.roleGuide,
    'handoverPending 时用本端凭据 resume 等待安全交接。' + WAKE_GUIDE,
    ...(role === 'worker' ? ['仅等待型平台适用。' + WAIT_GUIDE] : []),
    `仅在缺项或失败时查阅 ${path.resolve(referencePath)}。`].join('\n');
  return {
    schemaVersion: SCHEMA_VERSION, invitationId, role, operation,
    workspace: path.resolve(workspace), client: path.resolve(clientPath), data: path.resolve(dataRoot), reference: path.resolve(referencePath),
    platformSelectionRequired: true, platformSelectionOwner: 'receiver', platformOptions: options,
    commandTemplate, sessionRequirements: {...SESSION_REQUIREMENTS},
    ...(role === 'worker' ? {workerId, ...(capability ? {capability} : {})} : {}), text
  };
}

// [AI-added] 2026-09-21
function rebindPlatformSpec(provider) {
  if (provider === 'any') return { ...REBIND_ANY_PLATFORM, flag: '<当前真实平台>' };
  if (provider === 'wait') return { ...REBIND_WAIT_PLATFORM, flag: '<真实平台名>' };
  if (REBIND_PLATFORMS[provider]) return { ...REBIND_PLATFORMS[provider], flag: provider };
  // A legal wait-only host the console already knows (zcode, …) is named directly.
  if (continuationMode(provider) === 'wait') return { label: provider + ' 等待型平台', sessionIdRequired: false, hint: REBIND_WAIT_PLATFORM.hint, flag: provider };
  return undefined;
}

function quotePath(value) {
  return "'" + value.replaceAll("'", process.platform === 'win32' ? "''" : "'\"'\"'") + "'";
}

// [AI-added] 2026-09-21
function rebindVariant(provider, { role, workerId, capability, invitationId, dataRoot, workspace, clientPath, referencePath, recover }) {
  const spec = rebindPlatformSpec(provider);
  if (!spec) throw Error('Unsupported rebind platform ' + provider);
  const commandTemplate = `rebind --managed-rebind --provider ${spec.flag}${spec.sessionIdRequired ? ' --session-id <当前真实会话 ID>' : ''} --role ${role}${role === 'worker' ? ` --worker-id ${workerId}${capability ? ` --capability ${capability}` : ''}` : ''} --invitation-id ${invitationId} --workspace ${quotePath(workspace)} --data ${quotePath(dataRoot)}${recover ? ' --recover --confirmed-stopped' : ''}`;
  const platformGuide = provider === 'any'
    ? `平台适配：${spec.hint} Codex 显式选择后读取 CODEX_THREAD_ID，Antigravity 读取 ANTIGRAVITY_CONVERSATION_ID，MiMo、CodeArts、OpenCode、DSH 等 wake 平台必须使用宿主提供的真实 --session-id，Qoder 可用本邀请的一次性 --invitation-id。`
    : `平台适配（${spec.label}）：${spec.hint}接收会话若不是 ${spec.label}，改用对应平台的提示词，不要沿用本条命令或伪造会话 ID。`;
  // The Qoder handshake Hook and discover-session only recognise the INVITE marker, so a
  // managed rebind must carry it next to its own label or the receiving session cannot bind.
  const mode = recover ? '已由管理台确认旧会话停止，接管原任务。' : '安全交接，旧端结算后换绑。';
  const receipt = '按回执继续。handoverPending:true 时用本端凭据执行 resume 等待交接。返回 job 时处理该项工作，提交后按回执继续。nextAction 为 standby 且 parked:true 时已完成待命，可结束当前回合。其他情况按 nextInstruction 处理。';
  const wait = role === 'worker' && (provider === 'any' || continuationMode(provider) === 'wait') ? '\n若为等待型平台，' + WAIT_GUIDE : '';
  const text = `[TASK-DISPATCH-REBIND:${invitationId}] [TASK-DISPATCH-INVITE:${invitationId}]\n${DISPATCH_CONTEXT}\n目标平台：${spec.label}。一次性邀请 30 分钟内有效。${mode}\n${platformGuide}\n在目标项目的本会话中直接执行一次：\nnode ${quotePath(clientPath)} ${commandTemplate}\n\n服务在此请求内核验会话、配置续接并尝试领取或待命。${receipt}${wait}\n仅在缺项或报错时查阅 ${referencePath}。`;
  return { provider, label: spec.label, sessionIdRequired: spec.sessionIdRequired, sessionHint: spec.hint, commandTemplate, text };
}

// [AI-added] 2026-09-17 11:46
// [AI-added] 2026-09-21: preferredProvider only pins the variant the console shows first; the
// receiving side still confirms its own platform, and every other variant stays selectable.
function buildRebindInvitation({ role, workspace, dataRoot, clientPath, referencePath, workerId, capability, invitationId, recover = false, preferredProvider }) {
  const base = buildInvitation({ role, workspace, dataRoot, clientPath, referencePath, workerId, capability, invitationId });
  const context = { role, workerId, capability, invitationId, dataRoot: base.data, workspace: base.workspace, clientPath: base.client, referencePath: base.reference, recover };
  const order = rebindPlatformOrder(role);
  const genericWait = order.indexOf('wait');
  // A wait-only host the console already knows replaces the generic placeholder option.
  if (genericWait >= 0 && preferredProvider && !order.includes(preferredProvider) && continuationMode(preferredProvider) === 'wait') order[genericWait] = preferredProvider;
  const platforms = [...order, 'any'].map(provider => rebindVariant(provider, context));
  const chosen = platforms.find(item => item.provider === preferredProvider) || platforms.at(-1);
  return { ...base, operation: 'rebind', managedRebind: true, recover, provider: chosen.provider, platformLabel: chosen.label, platforms, commandTemplate: chosen.commandTemplate, text: chosen.text };
}

// [AI-added] 2026-09-17 09:42
// [AI-added] 2026-09-17 11:46
function joinPlatforms(role) {
  return [...rebindPlatformOrder(role), 'any'].map(provider=>({provider,label:rebindPlatformSpec(provider).label}));
}
function buildJoinInvitation(options) {
  const base = buildInvitation(options);
  const platforms = [...rebindPlatformOrder(options.role), 'any'].map(provider => {
    const spec = rebindPlatformSpec(provider);
    const session = spec.sessionIdRequired ? ' --session-id <当前真实会话 ID>' : '';
    const handshake = ['qoder','wait','any'].includes(provider) ? ` --invitation-id ${base.invitationId}` : '';
    const commandTemplate = `connect --provider ${spec.flag}${session} --role ${base.role}${base.role === 'worker' ? ` --worker-id ${base.workerId}${base.capability ? ` --capability ${base.capability}` : ''}` : ''}${handshake} --join-invitation ${base.invitationId} ${locations(base.workspace,base.data)} --compact`;
    const command = `node ${quotePath(base.client)} ${commandTemplate}`;
    const assignment = base.role === 'worker' ? `worker / ${base.workerId}，${base.capability || 'general'}` : base.role;
    const receipt = provider === 'wait' ? WAIT_GUIDE : WAKE_GUIDE +
      (provider === 'any' && base.role === 'worker' ? '\n若为等待型平台，' + WAIT_GUIDE : '');
    const text = [`[TASK-DISPATCH-INVITE:${base.invitationId}] 使用 $task-dispatch 加入 Web 项目「${options.title || ''}」。角色：${assignment}。${options.responsibilities || ''}`,
      `平台：${spec.label}。复用接收端已确认的平台，不重复询问。缺失时核实，不猜测身份、不借用凭据。${spec.hint}`,
      command, receipt, (base.role === 'brain' ? '读取 brief 与 staffing，Web 已配置成员，不重复 staff 或发邀请。' : '') +
      '首次接入不授权开工，等待 Web 确认开始。换人须使用改绑邀请。'].join('\n');
    return { provider, label: spec.label, sessionIdRequired: spec.sessionIdRequired, sessionHint: spec.hint, commandTemplate, text };
  });
  const chosen = platforms.at(-1);
  return { ...base, operation: 'connect', kind: 'join', platforms, provider: chosen.provider, commandTemplate: chosen.commandTemplate, text: chosen.text };
}
module.exports = {joinPlatforms, SCHEMA_VERSION, SESSION_REQUIREMENTS, providerChoices, buildInvitation, buildRebindInvitation, buildJoinInvitation};
