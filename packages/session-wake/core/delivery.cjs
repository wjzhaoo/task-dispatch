'use strict';

const host = require('./host-call.cjs');
const {assertIdentity} = require('./binding.cjs');
const {hasUserMarker} = require('./markers.cjs');

function errorText(error, repair) {
  return [error.message, error.wakeHint, repair?.note].filter(Boolean).join('; ');
}

async function repairHost(adapter, error, timeoutMs) {
  if (!adapter?.repairBridge || !(error.restartable || error.repairAction)) return null;
  return host.bounded('Host repair', () => adapter.repairBridge(error), timeoutMs, adapter);
}

// Notice access is synchronous. update must durably reserve "sending" before
// the adapter is invoked and return false if the caller lost ownership.
async function deliver({
  adapter, binding, workspace, marker, message, notice, update, current,
  readTimeoutMs, sendTimeoutMs, repair, retryAfterRepair = false,
  uncertainMessage = 'Delivery uncertain; check the target session before sending another message.',
  allowBareMarker = false, allowHistoryOnly = false
}) {
  const cancelled = {status:'cancelled'};
  if (!current()) return cancelled;
  const initial = notice() || {};
  if (initial.status === 'sent') return {status:'sent', duplicate:true};

  const info = await host.read(adapter, binding, readTimeoutMs);
  if (!current()) return cancelled;
  const previous = notice() || {};
  if (previous.status === 'sent') return {status:'sent', duplicate:true};
  const recovering = ['sending', 'uncertain'].includes(previous.status);
  const found = hasUserMarker(info, '[' + marker + ']', allowBareMarker);
  // Some older dispatch adapters return only history on recovery. Such a
  // response can settle an existing receipt but can never authorize a send.
  if (!(allowHistoryOnly && recovering && found && !info.thread?.id && !info.thread?.cwd)) {
    assertIdentity(info, binding, workspace);
  }
  if (found) {
    update({status:'sent', marker, at:previous.at || new Date().toISOString(), error:null});
    return {status:'sent', reconciled:true};
  }
  if (recovering) {
    const error = previous.error || uncertainMessage;
    if (previous.status === 'sending' && initial.status === 'sending') update({status:'uncertain', error});
    return {status:'uncertain', error};
  }
  if (info.thread.reachable === false) return {status:'pending', reason:'offline'};
  const state = info.thread.status?.type || 'unknown';
  // MiMo can omit the initial activity event. Its explicit busy rejection
  // proves non-delivery and is safe to retry on the next invocation.
  if (state !== 'idle' && !(binding.provider === 'mimo' && state === 'unknown')) {
    return {status:'pending', reason:state};
  }

  const at = new Date().toISOString();
  if (update({status:'sending', marker, at, error:null}) === false) return cancelled;
  let result;
  try {
    const response = await host.send(adapter, {...binding, workspace}, '[' + marker + '] ' + message,
      sendTimeoutMs, () => current() && ['sending', 'uncertain'].includes(notice()?.status));
    if (response === false || response?.delivered === false || response?.accepted === false ||
        response?.ok === false || response?.success === false) {
      throw Error('Host did not confirm delivery');
    }
    result = {status:'sent', error:null};
  } catch (error) {
    const action = await repair?.(adapter, error);
    const retry = error.safeToRetry === true || (retryAfterRepair && action?.attempted);
    result = {status:retry ? 'pending' : 'uncertain', error:errorText(error, action)};
  }
  // Never turn a failed persistence operation into permission to send again.
  // A failed receipt write leaves the durable "sending" record to reconcile.
  if (notice()?.status !== 'sent') update(result);
  return result;
}

module.exports = {deliver, errorText, repairHost};
