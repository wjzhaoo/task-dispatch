'use strict';
const fs = require('node:fs');
const path = require('node:path');

function locate(root, threadId, options = {}) {
  if (!/^[a-f0-9-]{36}$/i.test(threadId)) return { reason: 'invalid_thread_id' };
  if (!fs.existsSync(root)) return { reason: 'log_root_missing' };
  const found = [];
  // [AI-added] 2026-09-24 14:25: Compile once while scanning the session tree.
  const resumedName = options.current ? new RegExp(threadId + '_[a-f0-9-]{36}\\.jsonl$', 'i') : null;
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const file = path.join(dir,e.name);
      if (e.isDirectory()) walk(file);
      // [AI-added] 2026-09-24 14:23: Resumed Codex rollouts append another UUID after the thread ID.
      else if (e.name.endsWith(threadId + '.jsonl') || resumedName?.test(e.name)) found.push(file);
    }
  }
  walk(root);
  if (!found.length) return { reason: 'log_not_found' };
  // [AI-added] 2026-09-24 14:23: Wake needs the newest rollout; usage keeps its strict ambiguity rule.
  if (options.current) {
    // [AI-added] 2026-09-24 14:27: Choose the newest rollout start, then the active file on ties.
    const started = file => path.basename(file).match(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}/)?.[0] || '';
    return { file: found.sort((a,b) => started(b).localeCompare(started(a)) || fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs || b.localeCompare(a))[0] };
  }
  if (found.length !== 1) return { reason: 'log_ambiguous' }; // Ambiguous logs must never double count.
  return { file: found[0] };
}
function discover(root, threadId) { return locate(root, threadId).file || null; }
// [AI-added] 2026-09-24 14:23: Current wake resolution includes suffixed session files.
function discoverCurrent(root, threadId) { return locate(root, threadId, { current: true }).file || null; }
module.exports = {locate, discover, discoverCurrent};
