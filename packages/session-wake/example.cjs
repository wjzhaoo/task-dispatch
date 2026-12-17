'use strict';

// Local demonstration. No desktop application, bridge or credential is used.
const {createSessionWake} = require('./');
const workspace = process.cwd();
const mock = {
  async read(binding) {
    return {thread:{id:binding.threadId, cwd:workspace, status:{type:'idle'}}, turns:[]};
  },
  async send(binding, text) {
    if (!binding.canSend()) throw Error('绑定已变更');
    console.log('模拟收件', binding.threadId, text);
    return {delivered:true};
  }
};

async function main() {
  let state;
  const options = {
    adapters:{demo:mock},
    store:{load:() => state, save:value => { state = value; }}
  };
  const sessions = createSessionWake(options);
  const message = {id:'design-001', message:'新的设计需求已准备好，请继续处理。'};
  try {
    await sessions.bind({key:'designer', provider:'demo', workspace, sessionId:'design-room'});
    console.log('首次投递', (await sessions.wake('designer', message)).status);
  } finally {
    await sessions.close();
  }
  const restored = createSessionWake(options);
  try {
    console.log('恢复后已去重', (await restored.wake('designer', message)).duplicate);
  } finally {
    await restored.close();
  }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
