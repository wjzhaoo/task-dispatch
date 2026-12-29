'use strict';
// [AI-added] 2026-09-17 20:21: Bound host adapter calls so one hung response cannot freeze dispatch notifications.
// Standalone adapters need no coordinator. Dispatch services can provide one
// that owns the real operation, independently of the caller's time limit.
const coordinate = Symbol('host operation');
function bounded(label, invoke, timeoutMs, adapter) {
  let timer;
  const guard = adapter?.[coordinate];
  const controller = guard && new AbortController();
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = Error(label + ' timed out after ' + timeoutMs + ' ms');
      error.code = 'HOST_CALL_TIMEOUT';
      reject(error);
    }, timeoutMs);
  });
  const operation = Promise.resolve().then(() => guard ? guard(label, invoke, controller.signal) : invoke());
  return Promise.race([operation, timeout]).finally(() => {
    clearTimeout(timer);
    // Cancel a queued acquisition only. An operation already in progress
    // retains ownership until the adapter itself settles.
    controller?.abort();
  });
}

function read(adapter, binding, timeoutMs = 15000) {
  return bounded('Host read', () => adapter.read(binding), timeoutMs, adapter);
}

function detail(error) {
  return [...new Set([error.message, error.cause?.message, error.code || error.cause?.code].filter(Boolean))].join('; ');
}

function checkSend(binding) {
  if (binding.canSend && !binding.canSend()) {
    throw Object.assign(Error('The binding or pending attempt changed before delivery'), {safeToRetry:true});
  }
}

async function send(adapter, binding, message, timeoutMs = 30000, canSend = binding.canSend) {
  // A timeout does not cancel a provider's outstanding preflight read. Invalidate
  // its permission to start the actual transport even after the race has ended.
  let active = true;
  const target = {...binding, canSend: () => active && (!canSend || canSend())};
  try {
    return await bounded('Host send', () => {
      checkSend(target);
      return adapter.send(target, message);
    }, timeoutMs, adapter);
  } finally {
    active = false;
  }
}
module.exports = {bounded, read, send, checkSend, detail, coordinate};
