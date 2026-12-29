'use strict';

// A log approval describes ONE transition in the stage history. It is not a
// file exemption: worker writes and the read-only review tree never call it.
const fs = require('node:fs');
const path = require('node:path');
const {sha} = require('./storage.cjs');
const snap = require('./snapshot.cjs');
const {controlFile} = require('./scope-recovery.cjs');

function validateLogPath(file) {
  snap.validatePaths([file]);
  if (!/^docs\/logs\/[^/]+\.md$/i.test(file)) throw Error('Expected the exact docs/logs/<task>.md path');
  return file;
}

function readLog(d, p, snapshot, file) {
  if (!snapshot.files[file]) return '';
  const root = snapshot.id ? path.join(d.artifacts, snapshot.id, 'tree') : p.workspace;
  const data = fs.readFileSync(path.join(root, file));
  if (sha(data) !== snapshot.files[file].hash) throw Error('Task log changed during inspection');
  const text = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(data);
  if (/[\u0000\ufffd]/.test(text)) throw Error('Invalid task log text');
  return text;
}

// Preserve every old line, including its line ending. A progress row is
// often inserted in the middle of a Markdown table above a change history.
function additions(before, after, approvals) {
  const rows = text => text.match(/[^\n]*\n|[^\n]+$/g) || [];
  const old = rows(before), extra = [], rowHashes = [];
  // The original worker snapshot stays immutable. Restore the positions of
  // earlier verified insertions using hashes, without copying the task log
  // into service state. Rewriting an approved row is not a new entry.
  for (const prior of approvals) {
    prior.addedLines.forEach((line,index)=>old.splice(line-1,0,{hash:prior.rowHashes[index]}));
  }
  let i = 0, line = 0, chars = 0;
  if (before.startsWith('\ufeff') !== after.startsWith('\ufeff')) throw Error('Task log encoding changed');
  for (const row of rows(after)) {
    line++;
    if (row === old[i] || (old[i]?.hash && old[i].hash === sha(row))) { i++; continue; }
    rowHashes.push(sha(row));
    chars += row.length;
    if (chars > 16000 || extra.length >= 100) throw Error('Task log delta too large for individual verification');
    extra.push({line, text:row.replace(/\r?\n$/, '')});
  }
  if (i !== old.length || !extra.some(row => row.text.trim())) throw Error('Task log must contain only new entries');
  return {lines:extra,rowHashes};
}

function approvalsFor(store, p, b, from, to) {
  const result = new Map();
  if (!b || !from.id) return result;
  for (const item of p.logApprovals || []) {
    if (item.fromId !== from.id && item.reviewId !== from.id) continue;
    if (item.toId && item.toId !== to.id) continue;
    const round = p.reviewStages?.[item.roundId];
    if (!round || round.state === 'reset' || round.stageId !== b.stageId || round.round > b.round) continue;
    const base = item.fromId === from.id ? item.before : item.reviewBefore;
    const entries = result.get(item.path) || [];
    if (item.projectId !== p.id || item.goalId !== b.goalId || item.contractHash !== round.contractHash ||
        base !== (from.files[item.path]?.hash || null) || !item.verifiedBy || !item.reason ||
        !evidenceEvents(store,p,round).some(event=>event.id===item.eventId) ||
        item.previousAfter !== (entries.at(-1)?.after || base))
      throw Error('Task log verification evidence mismatch: '+item.path);
    entries.push(item);
    result.set(item.path,entries);
  }
  return result;
}

function check(d, p, b, from, to, message, inspection) {
  const approvals = approvalsFor(d.store,p,b,from,to);
  const paths = new Set([...snap.difference(from.files,to.files), ...approvals.keys()]);
  const changed = [...paths].filter(file=>{
    if (controlFile(file)) return false;
    const last = approvals.get(file)?.at(-1);
    return !last || last.after !== to.files[file]?.hash || last.mode !== to.files[file]?.mode;
  });
  if (!changed.length) return;
  const file = changed[0];
  if (!inspection || !b || changed.length !== 1 || !/^docs\/logs\/[^/]+\.md$/i.test(file)) {
    throw Error(message + ': ' + changed.slice(0, 10).join(', '));
  }
  validateLogPath(file);
  const designated = b.reviewTaskIds.map(id => p.tasks[id].taskLogPath).filter(Boolean);
  if (designated.length && !designated.includes(file)) throw Error('Log does not belong to this stage: ' + file);
  if (!designated.length && Object.values(p.tasks).some(t => t.taskLogPath === file && t.goalId !== b.goalId))
    throw Error('Log belongs to a different goal');
  const before = from.files[file], after = to.files[file];
  if (!after || (!before && !designated.length) || (before && before.mode !== after.mode))
    throw Error('Cannot approve a deleted, unregistered new or mode-changed log');
  if (inspection.delta) throw Error('Multiple unverified log transitions require separate investigation');
  const earlier = approvals.get(file) || [];
  const {lines,rowHashes} = additions(readLog(d,p,from,file), readLog(d,p,to,file), earlier);
  const previousAfter = earlier.at(-1)?.after || before?.hash || null;
  const reviewBefore = b.attempt && b.compositeArtifactId ?
    (snap.loadSnapshot(d.artifacts,b.compositeArtifactId).files[file]?.hash || null) : undefined;
  inspection.delta = {
    projectId:p.id, goalId:b.goalId, roundId:b.id, contractHash:b.contractHash,
    fromId:from.id, toId:to.id || null, path:file, before:before?.hash || null,
    previousAfter, reviewBefore, after:after.hash, mode:after.mode, lines, rowHashes, registered:designated.includes(file)
  };
}

// A wake, a failure report or a previous approval cannot be its own proof.
const progressEvents = new Set(['stage_registered','attempt_prepared','worker_submitted',
  'review_decision','stage_review_prepared','stage_review_settled','scope_returned']);

function evidenceEvents(store, p, b) {
  const members = new Set(b.reviewTaskIds);
  const events = store.state.events.filter(e => e.projectId === p.id && progressEvents.has(e.type) &&
    (!e.goalId || e.goalId === b.goalId) && (e.roundId ? e.roundId === b.id : members.has(e.taskId)) &&
    e.at >= b.createdAt);
  return events.map(({id, at, type, taskId, roundId, attemptId, artifactId, role, verdict}) =>
    ({id, at, type, taskId, roundId, attemptId, artifactId, role, verdict}));
}

function validateEvidence(delta, events, input) {
  if (!delta || input.logPath !== delta.path) throw Error('No matching verified log change');
  const event = events.find(e => e.id === input.eventId);
  if (!event || typeof input.logEvidence !== 'string' || !input.logEvidence.trim() || input.logEvidence.length > 2000)
    throw Error('Choose a matching stage event and explain the verified task log entries');
  return event;
}

function approve(store, p, delta, input, identity) {
  const round = p.reviewStages[delta.roundId];
  const event = validateEvidence(delta,evidenceEvents(store,p,round),input);
  const {lines, ...edge} = delta;
  const record = {...edge, reviewId:round.attempt ? round.compositeArtifactId : undefined, eventId:event.id, reason:input.logEvidence.trim(), verifiedBy:identity.clientId,
    at:new Date().toISOString(), author:null, addedLines:lines.map(row=>row.line)};
  p.logApprovals ||= [];
  p.logApprovals.push(record);
  store.event(store.state, 'task_log_verified', {projectId:p.id, roundId:round.id, path:edge.path,
    eventId:event.id, fromId:edge.fromId, toId:edge.toId, before:edge.before, after:edge.after});
}

module.exports = {validateLogPath, check, evidenceEvents, validateEvidence, approve};
