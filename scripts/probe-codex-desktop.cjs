'use strict';
const {rpc, discoverToolsPipe} = require('../packages/session-wake/core/codex-desktop.cjs');
async function main() {
  const pipe = await discoverToolsPipe({report: result => console.log(JSON.stringify(result))});
  console.log(JSON.stringify({selected:pipe}));
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={rpc,discoverToolsPipe};
