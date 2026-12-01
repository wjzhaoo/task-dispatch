'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const {appDir, descriptorFile, uuid, notice} = require('./antigravity-sidecar.cjs');

function retryable(message) { return Object.assign(Error(message), {safeToRetry:true}); }

class AntigravityWake {
  constructor({file = descriptorFile(), home = appDir(), env = process.env} = {}) {
    this.file = file;
    this.home = home;
    this.env = env;
    this.history = new Map();
  }
  bridge() {
    let entry;
    try { entry = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch {}
    if (!Number.isInteger(entry?.port) || entry.port < 1 || entry.port > 65535 || !/^[a-f0-9]{64}$/.test(entry.token)) {
      throw retryable('Antigravity sidecar unavailable; enable the task-dispatch sidecar in Antigravity');
    }
    return entry;
  }
  async request(bridge, route, binding, extra = {}) {
    const response = await fetch('http://127.0.0.1:' + bridge.port + '/' + route, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(11000),
      headers:{'Content-Type':'application/json', Authorization:'Bearer ' + bridge.token},
      body:JSON.stringify({id:binding.threadId, workspace:binding.workspace, ...extra})
    }).catch(error => {
      if (route !== 'send' || error.cause?.code === 'ECONNREFUSED') throw retryable('Antigravity sidecar unavailable; check that it is running');
      throw Error('Antigravity delivery unconfirmed');
    });
    let result;
    try { result = await response.json(); }
    catch {
      if (route === 'send') throw Error('Antigravity delivery unconfirmed');
      throw retryable('Antigravity sidecar returned an invalid response');
    }
    if (response.ok) return result;
    const detail = result.error || 'Antigravity sidecar rejected the request';
    if (route !== 'send' || [400,403,409,413].includes(response.status)) throw retryable(detail);
    throw Error(detail);
  }
  async verify(binding) {
    if (!uuid.test(binding.threadId)) throw Error('Antigravity requires a real conversation UUID');
    return this.request(this.bridge(), 'inspect', binding);
  }
  async markers(id) {
    // Keep marker strings only. Assistant text and tool output cannot prove receipt.
    const file = path.join(this.home, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    let stat;
    try { stat = await fs.promises.stat(file); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const cached = this.history.get(id);
    if (cached?.size === stat.size && cached.mtime === stat.mtimeMs) return cached.markers;
    const markers = new Set();
    const input = fs.createReadStream(file, {encoding:'utf8'});
    const lines = readline.createInterface({input, crlfDelay:Infinity});
    try {
      for await (const line of lines) {
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (typeof row?.content !== 'string') continue;
        if (row.type === 'SYSTEM_MESSAGE') {
          const envelope = /(?:^|\n)\[Message\][^\r\n]*?\bcontent=/.exec(row.content);
          const marker = envelope && notice.exec(row.content.slice(envelope.index + envelope[0].length));
          if (marker) markers.add(marker[0]);
        } else if (row.type === 'USER_INPUT') {
          for (const match of row.content.matchAll(/\[TASK-DISPATCH-INVITE:[a-f0-9-]{36}\]/gi)) markers.add(match[0]);
        }
      }
    } finally { lines.close(); input.destroy(); }
    const values = [...markers];
    this.history.set(id, {size:stat.size, mtime:stat.mtimeMs, markers:values});
    return values;
  }
  async read(binding) {
    const info = await this.verify(binding);
    const markers = await this.markers(binding.threadId);
    return {...info, turns:markers.map(text => ({items:[{type:'userMessage', content:[{text}]}]}))};
  }
  async discoverInvitation({workspace, invitationId}) {
    const id = this.env.ANTIGRAVITY_CONVERSATION_ID;
    if (!uuid.test(id)) throw Error('Antigravity session discovery requires ANTIGRAVITY_CONVERSATION_ID from the receiving conversation');
    await this.verify({threadId:id, workspace});
    return (await this.markers(id)).includes('[TASK-DISPATCH-INVITE:' + invitationId + ']') ? [{id, directory:workspace}] : [];
  }
  async send(binding, message) {
    const marker = notice.exec(message)?.[0];
    if (!uuid.test(binding.threadId) || !marker || binding.model !== undefined) throw retryable('Antigravity wake requires a conversation UUID, a notification marker and the original session model');
    const bridge = this.bridge();
    const {ticket} = await this.request(bridge, 'prepare', binding);
    let markers;
    try { markers = await this.markers(binding.threadId); }
    catch { throw retryable('Antigravity conversation transcript unavailable'); }
    if (markers.includes(marker)) return {delivered:true, evidence:'transcript'};
    if (!ticket) throw retryable('Antigravity conversation is busy or its state is unknown');
    if (binding.canSend && !binding.canSend()) throw retryable('The binding or pending attempt changed before delivery');
    const result = await this.request(bridge, 'send', binding, {message, ticket});
    if (result.delivered !== true) throw Error('Antigravity delivery unconfirmed');
    return result;
  }
}
module.exports = {AntigravityWake};
