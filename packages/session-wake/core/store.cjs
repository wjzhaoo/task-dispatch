'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {atomic} = require('./atomic.cjs');
const {required, configuration} = require('./binding.cjs');

function validate(state) {
  if (state?.version !== 1 || !Array.isArray(state.bindings) || !state.deliveries ||
      typeof state.deliveries !== 'object' || Array.isArray(state.deliveries)) throw Error('Invalid session-wake state');
  const keys = new Set(), targets = new Set();
  for (const entry of state.bindings) {
    const {key, generation, workspace, binding} = entry;
    required(key, 'key');
    required(generation, 'generation');
    if (!path.isAbsolute(workspace)) throw Error('Invalid binding workspace');
    const normalized = configuration({workspace}, binding);
    const target = JSON.stringify([binding.provider, binding.threadId]);
    if (normalized.provider !== binding.provider || normalized.workspace !== binding.workspace ||
        keys.has(key) || targets.has(target)) throw Error('Invalid or duplicate binding');
    keys.add(key);
    targets.add(target);
  }
  for (const receipt of Object.values(state.deliveries)) {
    if (!receipt?.digest || !['pending','sending','sent','uncertain'].includes(receipt.status)) {
      throw Error('Invalid session-wake receipt');
    }
  }
  return state;
}

// Lock only the synchronous read-modify-rename section, never host I/O. A
// concurrent writer must re-read the reservation before it can start a send.
function fileStore(dataDir) {
  const root = path.resolve(required(dataDir, 'dataDir'));
  const file = path.join(root, 'session-wake.json'), lock = file + '.lock';
  fs.mkdirSync(root, {recursive:true, mode:0o700});
  return {
    load() {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    },
    save(state) { atomic(file, state); },
    transaction(fn) {
      const deadline = Date.now() + 3000;
      while (true) {
        try {
          fs.writeFileSync(lock, JSON.stringify({pid:process.pid}), {flag:'wx', mode:0o600});
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          if (Date.now() >= deadline) throw Error('Session storage is locked: ' + lock);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      try { return fn(); }
      finally { fs.unlinkSync(lock); }
    }
  };
}

function sync(value) {
  if (value && typeof value.then === 'function') throw Error('Session storage must be synchronous');
  return value;
}

function openStore({dataDir, store}) {
  if (store && dataDir !== undefined) throw Error('Specify either dataDir or store');
  store ??= fileStore(dataDir);
  if (typeof store.load !== 'function' || typeof store.save !== 'function') throw Error('store requires load() and save(state)');
  const read = () => {
    const state = sync(store.load());
    return state === undefined ? {version:1, bindings:[], deliveries:{}} : validate(state);
  };
  read();
  return {
    read,
    change(edit) {
      const commit = () => {
        const draft = structuredClone(read());
        if (edit(draft) === false) return false;
        sync(store.save(validate(draft)));
        return true;
      };
      return store.transaction ? sync(store.transaction(commit)) : commit();
    },
    close: () => store.close?.()
  };
}

module.exports = {openStore};
