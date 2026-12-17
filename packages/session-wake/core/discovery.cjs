'use strict';

const {WakeProviders, normalizeProvider} = require('./providers.cjs');
const {bounded, detail} = require('./host-call.cjs');
const {sameWorkspace} = require('./binding.cjs');

const {invitationMarker:marker} = require('./markers.cjs');

async function find(adapter, input, includeDescriptor) {
  const {workspace, invitationId} = input;
  const eligible = s => typeof s.id === 'string' && s.id.trim() && sameWorkspace(workspace, s.directory);
  if (typeof adapter.discoverInvitation === 'function') {
    return (await adapter.discoverInvitation(input, {includeDescriptor})).filter(eligible);
  }
  if (!adapter.sessions || !adapter.messages) throw Error('Host requires an explicit session ID');
  const matches = [];
  for (const session of await adapter.sessions(workspace)) {
    if (!eligible(session)) continue;
    const messages = await adapter.messages(session);
    if (messages.some(m => m.info?.role === 'user' && (m.parts || []).some(part =>
      part.type === 'text' && typeof part.text === 'string' && part.text.includes(marker(invitationId))))) {
      matches.push(session);
    }
  }
  return matches;
}

async function discover({workspace, invitationId, provider}, adapters = new WakeProviders(),
    {timeoutMs = 15000, includeDescriptor = false} = {}) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(invitationId || '')) throw Error('A generated --invitation-id is required for session discovery');
  if (!provider || provider === 'auto') throw Error('discover-session requires an explicit --provider');
  provider = normalizeProvider(provider);
  const check = {provider, status:'checked'}, checks = [check];
  let matches = [];
  try {
    const adapter = adapters.forProvider(provider);
    matches = await bounded('Session discovery', () => find(adapter, {invitationId, workspace}, includeDescriptor), timeoutMs);
  } catch (error) {
    check.status = 'unavailable';
    check.error = detail(error);
  }
  if (matches.length !== 1) {
    return {identified:false, nextAction:'attention', reason:matches.length ? 'ambiguous_invitation' : 'invitation_not_found', checks,
      nextInstruction:(check.error ? provider + ': ' + check.error + '。' : '') + '无法唯一核实接收本邀请的会话。请确保邀请原文只发给一个目标会话；可补充宿主提供的真实 --session-id，或生成新邀请，不按目录猜测。'};
  }
  const {id, directory, descriptorPath} = matches[0];
  return {identified:true, provider, sessionId:id, workspace:directory, checks,
    ...(provider === 'qoder' && includeDescriptor && descriptorPath ? {descriptorPath} : {})};
}

module.exports = {discover, marker};
