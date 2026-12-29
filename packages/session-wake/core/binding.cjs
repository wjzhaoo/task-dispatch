'use strict';

const path = require('node:path');
const {bounded} = require('./host-call.cjs');
const {normalizeProvider} = require('./providers.cjs');

function required(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw Error(label + ' required');
  return value;
}

function sameWorkspace(expected, actual) {
  return typeof expected === 'string' && typeof actual === 'string' &&
    path.isAbsolute(expected) && path.isAbsolute(actual) && path.relative(expected, actual) === '';
}

function assertIdentity(info, binding, workspace) {
  const thread = info?.thread;
  if (thread?.id !== binding.threadId) throw Error('Session identity mismatch: expected ' + binding.threadId + ', got ' + thread?.id);
  if (!sameWorkspace(workspace, thread.cwd)) throw Error('Session workspace mismatch: expected ' + workspace + ', got ' + thread.cwd);
  return info;
}

// Keep the wire binding compatible with existing version 2 projects. Codex and
// MiMo get the expected workspace separately, never from the host's response.
function configuration({workspace, sessionId}, input, {inferModel = false} = {}) {
  const provider = normalizeProvider(input.provider);
  if (!provider) throw Error('Wake binding requires explicit provider');
  const threadId = required(input.threadId, 'threadId');
  if (sessionId && sessionId !== threadId) throw Error('Wake thread differs from connected session');
  const {turnId, model, descriptorPath} = input;
  if (provider === 'codex' || turnId !== undefined) required(turnId, 'turnId');
  if (provider === 'mimo' && !(inferModel && model === undefined) &&
      (typeof model !== 'string' || !/^[^\s/]+\/[^\s]+$/.test(model))) throw Error('MiMo requires explicit provider/model');
  if (['qoder','opencode','codearts'].includes(provider) && model !== undefined &&
      (typeof model !== 'string' || !/^[^\s/]+\/\S+$/.test(model))) throw Error(provider + ' model must be provider/model; omit it to preserve the session model');
  if (provider === 'antigravity' && model !== undefined) throw Error('Antigravity wake preserves the session model; omit --model');
  if (provider === 'dsh' && model !== undefined) throw Error('DSH wake preserves the session model; omit --model');
  if (provider === 'qoder' && descriptorPath !== undefined && (typeof descriptorPath !== 'string' ||
      !path.isAbsolute(descriptorPath) || path.basename(descriptorPath) !== 'task-dispatch-bridge.json')) throw Error('Invalid Qoder bridge descriptor path');
  if (model !== undefined) required(model, 'model');
  return {provider, threadId,
    ...(provider === 'qoder' && descriptorPath ? {descriptorPath:path.resolve(descriptorPath)} : {}),
    ...(turnId ? {turnId} : {}), ...(model ? {model} : {}),
    ...(!['codex','mimo'].includes(provider) ? {workspace} : {})};
}

async function verify(adapter, binding, workspace, timeoutMs = 15000) {
  const info = await bounded('Host verify', () => typeof adapter.verify === 'function'
    ? adapter.verify(binding) : adapter.read(binding), timeoutMs, adapter);
  return assertIdentity(info, binding, workspace);
}

async function prepareBinding(adapter, input, timeoutMs = 15000) {
  const {sessionId, workspace} = input;
  required(sessionId, 'sessionId');
  const provider = normalizeProvider(input.provider);
  let turnId = input.turnId;
  if (provider === 'codex' && !turnId) {
    turnId = await bounded('Resolve Codex turn', () => adapter.resolveTurn?.(sessionId, workspace), timeoutMs, adapter);
    if (!turnId) throw Error('Codex 缺少真实 turnId，请提供当前会话的真实回合 ID。');
  }
  const candidate = configuration(input, {...input, provider, threadId:sessionId, turnId}, {inferModel:true});
  const info = await verify(adapter, candidate, workspace, timeoutMs);
  if (provider === 'mimo' && !candidate.model) {
    if (!info.model) throw Error('MiMo 会话缺少模型信息，请补充已确认的 provider/model。');
    return configuration(input, {...candidate, model:info.model});
  }
  return candidate;
}

module.exports = {required, sameWorkspace, assertIdentity, configuration, verify, prepareBinding};
