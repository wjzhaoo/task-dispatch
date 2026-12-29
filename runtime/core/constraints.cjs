'use strict';

// The service can police path boundaries and retain the evidence supplied by
// the brain. It cannot infer the speaker of a sentence in a generated plan.
const {validatePaths} = require('./snapshot.cjs');
const {sha} = require('./storage.cjs');
const {nonempty} = require('./contracts.cjs');
const {validateLogPath} = require('./log-recovery.cjs');

function note(value,label) {
  const text=nonempty(value,label).trim();
  if (text.length > 2000) throw Error(label+' must be at most 2000 characters');
  return text;
}

function declarations(input) {
  const fields={};
  if (input.taskLogPath !== undefined) fields.taskLogPath = validateLogPath(input.taskLogPath);
  if (input.userConstraints !== undefined) {
    if (!Array.isArray(input.userConstraints)) throw Error('userConstraints must be an array');
    fields.userConstraints = input.userConstraints.map(rule => {
      const text=note(rule?.text,'User constraint'), source=note(rule?.source,'User constraint source');
      if (rule.prohibitedPaths !== undefined) validatePaths(rule.prohibitedPaths);
      return {text,source,...(rule.prohibitedPaths ? {prohibitedPaths:[...rule.prohibitedPaths]} : {})};
    });
  }
  return fields;
}

function overlaps(path, other) {
  // Folder grants must not smuggle in one protected file. Windows accepts
  // equivalent spelling of ordinary case-insensitive file names.
  const key = value => value.toLowerCase().split('/').map(part=>part.replace(/[ .]+$/g,'')).join('/');
  const a=key(path), b=key(other);
  return a===b || (a.endsWith('/') && b.startsWith(a)) || (b.endsWith('/') && a.startsWith(b));
}

function rules(project, goalId) {
  return Object.values(project.tasks || {}).filter(t=>t.goalId===goalId).flatMap(t=>t.userConstraints || []);
}

function checkScope(project, task, paths, extra=[]) {
  const locked=[...rules(project,task.goalId),...extra];
  for (const file of paths) {
    for (const rule of locked) {
      if (!rule.prohibitedPaths?.some(deny=>overlaps(file,deny))) continue;
      // A specific exception to an earlier instruction cannot authorize a
      // new prohibition from a different user decision.
      const version=sha(JSON.stringify(rule));
      const exception=task.constraintDecisions?.some(x=>x.source==='user' &&
        x.approvedPaths?.includes(file) && x.ruleVersions?.includes(version));
      if (!exception) throw Error('Explicit user constraint: '+file+' requires a recorded user exception for this task');
    }
  }
}

function prepare(p, record) {
  const edits = record.request.revisions;
  if (!Array.isArray(edits) || new Set(edits.map(x=>x.taskId)).size!==edits.length)
    throw Error('Expected unique task revisions');
  return edits.map(edit=>{
    if (Object.keys(edit).some(key=>!['taskId','source','evidence','approvedPaths','allowedPaths','instructions'].includes(key)))
      throw Error('Recovery may change only instructions and allowed paths');
    if (!record.affectedTasks.includes(edit.taskId)) throw Error('Revision outside the recovery scope');
    if (!['brain','user'].includes(edit.source)) throw Error('Revision source must be brain or user');
    const t=p.tasks[edit.taskId], revision=t.contractRevision+1;
    const allowedPaths=edit.allowedPaths ?? t.allowedPaths;
    const instructions=edit.instructions ?? t.instructions;
    validatePaths(allowedPaths);
    if (instructions===t.instructions && JSON.stringify(allowedPaths)===JSON.stringify(t.allowedPaths))
      throw Error('Revision must change instructions or paths');
    const decision={source:edit.source, evidence:note(edit.evidence,'Scope decision evidence'),
      revision, recoveryId:record.id, at:record.at};
    if (edit.approvedPaths !== undefined) {
      validatePaths(edit.approvedPaths);
      if (edit.source!=='user' || edit.approvedPaths.some(file=>file.endsWith('/') || !allowedPaths.includes(file)))
        throw Error('Only a user decision may grant a named file in the revised task');
      decision.approvedPaths = [...edit.approvedPaths];
      decision.ruleVersions = rules(p,t.goalId).filter(rule=>rule.prohibitedPaths?.some(deny=>
        edit.approvedPaths.some(file=>overlaps(file,deny)))).map(rule=>sha(JSON.stringify(rule)));
    }
    nonempty(instructions,'instructions');
    const constraintDecisions = [...(t.constraintDecisions || []),decision];
    checkScope(p,{...t,constraintDecisions},allowedPaths);
    return {taskId:t.id,allowedPaths,instructions,constraintDecisions};
  });
}

function revise(d, p, changes, reason) {
  for (const {taskId,allowedPaths,instructions,constraintDecisions} of changes) {
    const t = p.tasks[taskId];
    t.constraintDecisions = constraintDecisions;
    // Keep the original acceptance, dependencies, reviewed validation and role.
    d.reviseTask(p.id,t.id,{...t,instructions,allowedPaths},reason);
  }
}

module.exports={note,declarations,rules,checkScope,prepare,revise};
