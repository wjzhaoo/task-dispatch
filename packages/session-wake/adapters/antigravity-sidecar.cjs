'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {fileURLToPath} = require('node:url');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const {atomic} = require('../core/atomic.cjs');

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const notice = /^\[(TASK-DISPATCH-(?:WAKE|PLANNING|ATTENTION|SCOPE|BATCH):[^\]\s]+)\]/;
const appDir = () => process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
const descriptorFile = () => path.join(appDir(), 'sidecar_data', 'task-dispatch', 'data', 'bridge.json');
class HostError extends Error {}

function localOrigin(address) {
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}$/i.test(address || '')) throw new HostError('Antigravity requires a loopback ANTIGRAVITY_LS_ADDRESS');
  return new URL('http://' + address).origin;
}

async function agentapi(args, env) {
  // Windows ships agentapi.bat. Invoke its native executable directly so that
  // a notification containing shell syntax is always one literal argument.
  const native = env.TASK_DISPATCH_ANTIGRAVITY_LANGUAGE_SERVER || (process.platform === 'win32'
    ? path.join(env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe') : null);
  if (native && !path.isAbsolute(native)) throw Error('Antigravity requires an absolute language server path');
  const {stdout} = await execFile(native || 'agentapi', native ? ['agentapi', ...args] : args,
    {env, windowsHide: true, shell: false, timeout: 4500, maxBuffer: 512 * 1024, encoding: 'utf8'});
  return JSON.parse(stdout).response;
}

class AntigravityHost {
  constructor({env = process.env, run = args => agentapi(args, env), fetchImpl = fetch} = {}) {
    this.env = env;
    this.run = run;
    this.fetch = fetchImpl;
  }
  async inspect(id, workspace) {
    if (!uuid.test(id) || typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new HostError('Invalid Antigravity conversation ID or workspace');
    const origin = localOrigin(this.env.ANTIGRAVITY_LS_ADDRESS);
    const token = this.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!token) throw new HostError('Antigravity sidecar is missing its host credentials');
    const result = await this.run(['get-conversation-metadata', id]).catch(() => { throw new HostError('Antigravity agentapi metadata lookup failed'); });
    const metadata = result?.conversationMetadata?.metadata;
    const uris = [...(metadata?.workspaceUris || []), ...(metadata?.workspaces || []).map(w => w.workspaceFolderAbsoluteUri)];
    const match = uris.some(uri => {
      try { return path.relative(workspace, fileURLToPath(uri)) === ''; } catch { return false; }
    });
    if (!match) throw new HostError('Antigravity conversation workspace mismatch');
    // Check the live run state last, immediately before preparing a delivery.
    const response = await this.fetch(origin + '/product.v1.ConversationService/GetConversation', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4500),
      headers: {'Content-Type':'application/json', 'Connect-Protocol-Version':'1', 'x-antigravity-csrf-token':token},
      body: JSON.stringify({conversationId:id})
    }).catch(() => { throw new HostError('Antigravity conversation service unavailable'); });
    if (!response.ok) throw new HostError('Antigravity conversation lookup failed (HTTP ' + response.status + ')');
    const conversation = await response.json();
    if (conversation.id !== id || conversation.annotations?.archived) throw new HostError('Antigravity conversation is missing, archived or has a different ID');
    const state = conversation.state?.runState;
    const type = state === 'RUN_STATE_IDLE' ? 'idle' : ['RUN_STATE_RUNNING','RUN_STATE_CANCELLING'].includes(state) ? 'active' : 'unknown';
    return {id, cwd: workspace, status:{type}};
  }
  async deliver(id, message) {
    // Once agentapi starts, a timeout or malformed receipt cannot prove that
    // the host rejected the message. Never include subprocess output in errors.
    const result = await this.run(['send-message', id, message]).catch(() => { throw Error('Antigravity agentapi delivery unconfirmed'); });
    if (result?.sendMessage?.recipientId !== id || result.sendMessage.content !== message) throw Error('Antigravity delivery receipt mismatch');
    return {delivered:true};
  }
}

async function startSidecar({file = descriptorFile(), host = new AntigravityHost()} = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const sending = new Set();
  const ready = new Map();
  const server = http.createServer(async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, {'Content-Type':'application/json'});
      res.end(JSON.stringify(value));
    };
    if (req.headers.origin || req.headers.authorization !== 'Bearer ' + token) return reply(403, {});
    if (req.method !== 'POST' || !['/inspect','/prepare','/send'].includes(req.url)) return reply(404, {});
    let delivering = false, lockedId;
    try {
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 65536) return reply(413, {});
        chunks.push(chunk);
      }
      const {id, workspace, message, ticket} = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (req.url !== '/send') {
        const thread = await host.inspect(id, workspace);
        if (req.url === '/inspect') return reply(200, {thread});
        if (thread.status.type !== 'idle' || sending.has(id)) {
          ready.delete(id);
          return reply(200, {thread});
        }
        for (const [key, item] of ready) if (item.until <= Date.now()) ready.delete(key);
        const ticket = crypto.randomUUID();
        ready.set(id, {ticket, workspace, until:Date.now() + 3000});
        return reply(200, {ticket});
      }
      if (typeof message !== 'string' || !notice.test(message)) return reply(400, {error:'Invalid Antigravity wake marker'});
      // The dispatcher checks its live binding after /prepare. Consume once
      // and launch without another asynchronous lookup after that check.
      const prepared = ready.get(id);
      if (!prepared || prepared.ticket !== ticket || prepared.workspace !== workspace || prepared.until <= Date.now() || sending.has(id)) return reply(409, {error:'Antigravity send preparation expired'});
      ready.delete(id);
      if (res.destroyed) return;
      lockedId = id;
      sending.add(id);
      delivering = true;
      reply(200, await host.deliver(id, message));
    } catch (error) {
      // Only explicitly constructed diagnostics cross the sidecar boundary.
      reply(delivering ? 502 : 409, {error: delivering ? 'Antigravity delivery unconfirmed' : error instanceof HostError ? error.message : 'Antigravity session verification failed'});
    } finally {
      if (lockedId) sending.delete(lockedId);
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
    atomic(file, {port:server.address().port, token});
  } catch (error) { server.close(); throw error; }
  return server;
}
function main() {
  return startSidecar().catch(() => {
    console.error('Could not start the Antigravity task-dispatch sidecar');
    process.exitCode = 1;
  });
}
if (require.main === module) main();
module.exports = {main, AntigravityHost, startSidecar, descriptorFile, appDir, uuid, notice};
