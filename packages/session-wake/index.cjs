'use strict';

const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {WakeProviders, normalizeProvider, WAKE_PROVIDERS} = require('./core/providers.cjs');
const {required, sameWorkspace, prepareBinding, assertIdentity} = require('./core/binding.cjs');
const {discover} = require('./core/discovery.cjs');
const {invitationMarker, wakeMarker} = require('./core/markers.cjs');
const {deliver, repairHost} = require('./core/delivery.cjs');
const {openStore} = require('./core/store.cjs');
const host = require('./core/host-call.cjs');

const hash = value => createHash('sha256').update(value).digest('hex');
const lookup = (state, key) => state.bindings.find(entry => entry.key === key);

function describe(entry) {
  if (!entry) return undefined;
  const {key, workspace, binding:{threadId:sessionId, ...options}} = entry;
  return {...options, key, sessionId, workspace};
}

function createSessionWake(options = {}) {
  const {adapters, providerOptions, readTimeoutMs = 15000, sendTimeoutMs = 30000, autoRepair = false} = options;
  for (const ms of [readTimeoutMs, sendTimeoutMs]) {
    if (!Number.isInteger(ms) || ms < 1 || ms > 2147483647) throw Error('Invalid host timeout');
  }
  const providers = typeof adapters?.forProvider === 'function' ? adapters : new WakeProviders(providerOptions, adapters);
  const store = openStore(options);
  const active = new Set(), pending = new Map(), used = new Set();
  let closing;
  const ensureOpen = () => { if (closing) throw Error('Session wake is closed'); };
  const get = key => {
    ensureOpen();
    return lookup(store.read(), required(key, 'key'));
  };
  const bound = key => {
    const entry = get(key);
    if (!entry) throw Error('No binding for key: ' + key);
    return entry;
  };
  const current = entry => !closing && get(entry.key)?.generation === entry.generation;
  const providerFor = name => {
    const adapter = providers.forProvider(name);
    if (!adapter) throw Error('Wake provider not connected: ' + name);
    used.add(adapter);
    return adapter;
  };
  const track = async fn => {
    ensureOpen();
    const task = fn();
    active.add(task);
    try { return await task; }
    finally { active.delete(task); }
  };

  async function bind(input) {
    const key = required(input.key, 'key'), workspace = path.resolve(required(input.workspace, 'workspace'));
    const provider = normalizeProvider(required(input.provider, 'provider'));
    const sessionId = required(input.sessionId, 'sessionId');
    const previous = get(key);
    if (previous && (previous.binding.provider !== provider || previous.binding.threadId !== sessionId ||
        !sameWorkspace(previous.workspace, workspace))) throw Error('Key already bound; unbind it before changing sessions');
    const adapter = providerFor(provider);
    if (typeof adapter?.read !== 'function' || typeof adapter.send !== 'function') throw Error('Adapter requires read and send');
    const binding = await prepareBinding(adapter, {...input, workspace, provider,
      descriptorPath:input.descriptorPath ?? previous?.binding.descriptorPath,
      model:input.model ?? previous?.binding.model}, readTimeoutMs);
    ensureOpen();
    const entry = {key, workspace, generation:randomUUID(), binding};
    store.change(state => {
      const old = lookup(state, key);
      if (old?.generation !== previous?.generation) throw Error('Binding changed during verification');
      if (state.bindings.some(e => e.key !== key && e.binding.provider === provider &&
          e.binding.threadId === sessionId)) throw Error('Session already bound to another key');
      if (old && JSON.stringify(old.binding) === JSON.stringify(binding)) return false;
      if (old) state.bindings.splice(state.bindings.indexOf(old), 1);
      state.bindings.push(entry);
    });
    return describe(entry);
  }

  function unbind(key) {
    ensureOpen();
    required(key, 'key');
    return store.change(state => {
      const index = state.bindings.findIndex(entry => entry.key === key);
      if (index === -1) return false;
      state.bindings.splice(index, 1);
      // Keep receipts so reattaching the same session cannot replay old IDs.
    });
  }

  async function status(key) {
    const entry = bound(key), {binding, workspace} = entry;
    const info = await host.read(providerFor(binding.provider), binding, readTimeoutMs);
    if (!current(entry)) throw Error('Binding changed while checking status');
    const {thread} = assertIdentity(info, binding, workspace);
    return {...describe(entry), status:thread.status?.type || 'unknown', reachable:thread.reachable !== false};
  }

  async function repair(adapter, error) {
    if (autoRepair !== true || closing) return;
    try { return await repairHost(adapter, error, sendTimeoutMs); }
    catch { return {attempted:false, note:'Host repair failed'}; }
  }

  async function wake(key, {id, message}) {
    const entry = bound(key), {binding, workspace, generation} = entry;
    required(id, 'id');
    required(message, 'message');
    const digest = hash(message);
    // Retain the installed wire protocol. Application IDs and body text are
    // never interpolated into a marker or written to the receipt journal.
    const token = hash(JSON.stringify([key, binding.provider, binding.threadId, workspace, id]));
    const marker = wakeMarker(token);
    const receipt = state => {
      const item = state.deliveries[token];
      if (item && item.digest !== digest) throw Error('Message ID already used with different content');
      return item;
    };
    const notice = () => receipt(store.read());
    const done = notice();
    if (done?.status === 'sent') return {key, id, marker, status:'sent', duplicate:true};
    const flight = pending.get(generation);
    if (flight) {
      // Two independent idle checks could otherwise start competing turns.
      if (flight.token === token) return flight.task;
      return {key, id, marker, status:'pending', reason:'in_flight'};
    }
    if (!done) store.change(state => {
      if (lookup(state, key)?.generation !== generation) throw Error('Binding changed before delivery');
      if (receipt(state)) return false;
      state.deliveries[token] = {digest, status:'pending'};
    });

    const update = patch => store.change(state => {
      const old = receipt(state);
      if (!old || old.status === 'sent') return false;
      if (patch.status === 'sending' && (old.status !== 'pending' || lookup(state, key)?.generation !== generation)) return false;
      // Diagnostics may contain host data. Persist only delivery metadata.
      state.deliveries[token] = {...old, status:patch.status, at:patch.at || old.at};
    });
    const adapter = providerFor(binding.provider);
    const task = deliver({adapter, binding, workspace, marker, message, notice, update,
      current:() => current(entry), readTimeoutMs, sendTimeoutMs, repair})
      .then(result => ({key, id, marker, ...result}), async error => {
        await repair(adapter, error);
        throw error;
      });
    pending.set(generation, {token, task});
    try { return await task; }
    finally { pending.delete(generation); }
  }

  function close() {
    closing ??= Promise.allSettled([...active]).then(async () => {
      try { await Promise.all([...used].map(adapter => adapter.close?.())); }
      finally { await store.close(); }
    });
    return closing;
  }

  return {
    discover: input => track(() => discover({...input, workspace:path.resolve(required(input.workspace, 'workspace'))},
      {forProvider:providerFor}, {timeoutMs:readTimeoutMs, includeDescriptor:true})),
    bind: input => track(() => bind(input)),
    unbind,
    getBinding: key => describe(get(key)),
    list() { ensureOpen(); return store.read().bindings.map(describe); },
    status: key => track(() => status(key)),
    wake: (key, input) => track(() => wake(key, input)),
    close
  };
}

module.exports = {createSessionWake, WakeProviders, WAKE_PROVIDERS, normalizeProvider, invitationMarker};
