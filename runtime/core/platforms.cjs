'use strict';
const {ALIASES, WAKE_PROVIDERS, normalizeProvider} = require('../../packages/session-wake/core/providers.cjs');
const ROLE_PROVIDERS = Object.freeze({ brain: WAKE_PROVIDERS, reviewer: WAKE_PROVIDERS, ui_reviewer: WAKE_PROVIDERS });
function continuationMode(provider) { return WAKE_PROVIDERS.includes(normalizeProvider(provider)) ? 'wake' : 'wait'; }
function assertRoleProvider(role, provider) {
  const normalized = normalizeProvider(provider);
  if (normalized && ROLE_PROVIDERS[role] && !ROLE_PROVIDERS[role].includes(normalized)) {
    const providers = ROLE_PROVIDERS[role];
    throw Error(`${role} only supports ${providers.slice(0, -1).join(', ')} or ${providers.at(-1)} host providers`);
  }
  return normalized;
}
module.exports = {ALIASES,ROLE_PROVIDERS,WAKE_PROVIDERS,normalizeProvider,continuationMode,assertRoleProvider};
