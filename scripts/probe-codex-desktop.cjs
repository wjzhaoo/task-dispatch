// Experimental, read-only discovery of this Desktop build's private tools pipe.
// Does not modify Desktop files or start model turns.
const net = require('node:net');
const fs = require('node:fs');
function rpc(pipe, message, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipe); let buffer = Buffer.alloc(0), finished = false;
    const finish = (e, value) => { if (finished) return; finished = true; clearTimeout(timer); socket.destroy(); e ? reject(e) : resolve(value); };
    const timer = setTimeout(() => finish(Error('timeout')), timeoutMs);
    socket.on('error', e => finish(e)); socket.on('close', () => finish(Error('closed')));
    socket.on('connect', () => { const text = Buffer.from(JSON.stringify(message)); const header = Buffer.alloc(4); header.writeUInt32LE(text.length); socket.write(Buffer.concat([header,text])); });
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer,chunk]);
      if (buffer.length < 4) return;
      const size = buffer.readUInt32LE(); if (size > 8*1024*1024) return finish(Error('oversize'));
      if (buffer.length >= 4+size) { try { finish(null,JSON.parse(buffer.subarray(4,4+size).toString())); } catch(e) { finish(e); } }
    });
  });
}
const PIPE_ROOT = '\\\\.\\pipe\\';
async function discoverToolsPipe({rpcImpl = rpc, list = fs.promises.readdir, report = () => {}} = {}) {
  let names;
  try { names = await list(PIPE_ROOT); }
  catch (e) { throw Error('Codex Desktop pipe namespace unreadable: ' + e.message); }
  const required = ['read_thread','send_message_to_thread'];
  for (const prefix of ['codex-app-tools-', 'codex-browser-use-']) {
    const candidates = names.filter(name => name.toLowerCase().startsWith(prefix));
    if (!candidates.length) continue;
    try {
      // A stale pipe should not consume the entire verification timeout.
      return await Promise.any(candidates.map(async name => {
        const pipe = PIPE_ROOT + name;
        const result = await rpcImpl(pipe,{id:1,jsonrpc:'2.0',method:'tools/list',params:{threadStartKind:'all'}});
        const compatible = required.every(tool => result.result?.tools?.some(t => t.namespace === 'codex_app' && t.name === tool));
        report({pipe, compatible, error:result.error?.message});
        if (!compatible) throw Error('Incompatible Codex Desktop tools');
        return pipe;
      }));
    } catch {}
  }
  throw Error('Compatible Codex Desktop tools pipe unavailable (codex-app-tools / legacy codex-browser-use)');
}
async function main() {
  const pipe = await discoverToolsPipe({report: result => console.log(JSON.stringify(result))});
  console.log(JSON.stringify({selected:pipe}));
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={rpc,discoverToolsPipe};
