'use strict';

const ALIASES = Object.freeze({
  codeartsdoer: 'codearts', qodercn: 'qoder', 'qoder-cn': 'qoder', 'open-code': 'opencode'
});
const builtins = {
  codex: options => new (require('../adapters/codex-wake.cjs').CodexWake)(options),
  mimo: options => new (require('../adapters/mimo-wake.cjs').MimoWake)(options),
  qoder: options => new (require('../adapters/qoder-wake.cjs').QoderWake)(options),
  codearts: options => new (require('../adapters/codearts-wake.cjs').CodeArtsWake)(options),
  opencode: options => new (require('../adapters/opencode-wake.cjs').OpenCodeWake)(options),
  antigravity: options => new (require('../adapters/antigravity-wake.cjs').AntigravityWake)(options),
  dsh: options => new (require('../adapters/dsh-wake.cjs').DshWake)(options)
};
const WAKE_PROVIDERS = Object.freeze(Object.keys(builtins));

function normalizeProvider(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw Error('Invalid host provider');
  const name = value.toLowerCase();
  if (name === 'auto') throw Error('Provider auto is not allowed; specify the actual host provider');
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(name)) throw Error('Invalid host provider');
  return Object.hasOwn(ALIASES, name) ? ALIASES[name] : name;
}

class WakeProviders {
  constructor(options = {}, adapters) {
    // An injected set is exhaustive. Missing entries must never contact real hosts.
    this.adapters = adapters ?? Object.fromEntries(WAKE_PROVIDERS.map(name => [name, builtins[name](options[name])]));
  }
  forProvider(provider) {
    const name = normalizeProvider(provider);
    if (!name || !Object.hasOwn(this.adapters, name)) throw Error('Wake provider not connected: ' + provider);
    return this.adapters[name];
  }
}

module.exports = { ALIASES, WAKE_PROVIDERS, normalizeProvider, WakeProviders };
