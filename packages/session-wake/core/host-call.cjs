'use strict';
// [AI-added] 2026-09-17 20:21: Bound host adapter calls so one hung response cannot freeze dispatch notifications.
function bounded(label, invoke, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = Error(label + ' timed out after ' + timeoutMs + ' ms');
      error.code = 'HOST_CALL_TIMEOUT';
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve().then(invoke), timeout]).finally(() => clearTimeout(timer));
}

function read(adapter, binding, timeoutMs = 15000) {
  return bounded('Host read', () => adapter.read(binding), timeoutMs);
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
    }, timeoutMs);
  } finally {
    active = false;
  }
}
module.exports = {bounded, read, send, checkSend, detail};
