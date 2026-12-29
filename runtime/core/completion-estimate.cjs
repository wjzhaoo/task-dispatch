'use strict';
const { terminal, resolutionTime } = require('./task-state.cjs');
const { projectExhausted } = require('./attempts.cjs');
const MIN_SAMPLES = 3;

function stamp(value) {
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

// A stage accepts several tasks together. Earlier tasks' wall times include
// later tasks and the same final review. Count each millisecond only once.
function unionMs(intervals) {
  let end = -Infinity, total = 0;
  intervals.sort((a, b) => a[0] - b[0]);
  for (const [start, stop] of intervals) {
    if (stop <= end) continue;
    total += stop - Math.max(start, end);
    end = stop;
  }
  return total;
}

function history(tasks, rounds, now, source) {
  const spans = [], reviews = [], finals = [];
  for (const task of tasks) {
    if (!terminal(task)) continue;
    const start = stamp(task.attempts?.[0]?.startedAt), stop = stamp(resolutionTime(task));
    if (!(start < stop && stop <= now)) continue;
    spans.push([start, stop]);
    // Only the last successful preliminary pass is behind a task awaiting
    // final review. Costs of prior repairs stay in the full-task average.
    const last = task.attempts.at(-1);
    if (task.state === 'accepted' && last.role === 'reviewer' && last.settled) {
      const a = stamp(last.startedAt), b = stamp(last.settledAt);
      if (start <= a && a < b && b <= stop) reviews.push([a, b]);
    }
  }
  if (!spans.length) return null;
  for (const round of rounds) {
    if (round.verdict !== 'pass' || !round.attempt?.settled) continue;
    const a = stamp(round.attempt.startedAt), b = stamp(round.attempt.settledAt);
    if (a < b && b <= now) finals.push([a, b]);
  }
  const samples = spans.length, total = unionMs(spans);
  // Intersect the final-review windows with the measured task windows.
  // Rounds with missing task history cannot inflate the estimate.
  const final = finals.length ? total + unionMs(finals) - unionMs(spans.concat(finals)) : 0;
  const review = Math.min(total - final, unionMs(reviews));
  return { samples, source, mean:total / samples, final:final / samples, review:review / samples };
}

function forecast(tasks, rounds, unavailable, now, statsForScope) {
  if (!tasks.length) return { status:'empty' };
  const pending = tasks.filter(t => !terminal(t));
  if (!pending.length) {
    let completedAt = 0;
    for (const task of tasks) completedAt = Math.max(completedAt, stamp(resolutionTime(task)));
    return { status:'done', completedAt:completedAt && completedAt <= now ? completedAt : null };
  }
  if (unavailable) return { status:unavailable };
  if (pending.some(t => t.state === 'blocked' || t.state === 'uncertain') ||
      rounds.some(r => r.state === 'blocked')) return { status:'blocked' };
  const stats = statsForScope();
  if (!stats) return { status:'insufficient' };

  const { samples, mean, final, review } = stats;
  let remaining = 0, runningSince = 0, runningBudget = 0;
  const start = (attempt, budget) => {
    if (!attempt || attempt.settled) return;
    const since = stamp(attempt.startedAt);
    if (since > 0 && since <= now && budget > 0) {
      runningSince = since;
      runningBudget = budget;
    }
  };
  let held = 0;
  for (const task of pending) {
    const last = task.attempts?.at(-1);
    if (task.stageHeld) {
      held++;
      remaining += final || mean;
    } else if (task.state === 'reviewing' || task.state === 'review_ready') {
      remaining += review ? review + final : mean;
      if (task.state === 'reviewing') start(last, review || mean);
    } else {
      remaining += mean;
      if (task.state === 'running') start(last, mean - review - final || mean);
    }
  }
  // Only one managed attempt can run at a time. A shared stage's elapsed
  // time is deducted once and never consumes the next task's budget.
  for (const round of rounds) {
    if (['preparing','ready','reviewing'].includes(round.state)) {
      const members = Math.min(held, round.reviewTaskIds?.length ?? held);
      start(round.attempt, members * (final || mean));
    }
  }
  return { status:'estimated', samples, source:stats.source, fewSamples:samples < MIN_SAMPLES, remainingMs:Math.ceil(remaining),
    runningSince, runningBudgetMs:Math.ceil(runningBudget) };
}

// Stable data only. The browser advances the active clock locally, so a
// heartbeat alone never changes the catalog signature or detaches buttons.
function completionEstimates(project, {tasks = Object.values(project.tasks || {}), now = Date.now(),
  blocked = false, online = true, includeGoal = true} = {}) {
  const id = project.activeGoalId, goal = project.goals?.[id];
  const rounds = Object.values(project.reviewStages || {}).filter(r => r.state !== 'reset');
  const unavailable = !online ? 'offline' : project.paused || project.archivedAt ? 'paused'
    : blocked || projectExhausted(project) || goal?.state === 'blocked' || project.planning?.state === 'blocked' ? 'blocked'
    : !goal && project.startup?.state === 'waiting' ? 'waiting' : null;
  // A project cannot finish before its current goal. Use the same pace
  // for both scopes and prefer recent goal history once it is representative.
  const activeOnly = goal && tasks.every(t => t.goalId === id || terminal(t));
  const owned = goal && tasks.filter(t => t.goalId === id);
  const ownRounds = goal && rounds.filter(r => r.goalId === id);
  let baseline;
  const pace = () => {
    if (baseline !== undefined) return baseline;
    if (activeOnly) {
      baseline = history(owned, ownRounds, now, 'goal');
      if (owned.length === tasks.length || baseline?.samples >= MIN_SAMPLES) return baseline;
    }
    baseline = history(tasks, rounds, now, 'project');
    return baseline;
  };
  const overall = forecast(tasks, rounds, unavailable, now, pace);
  const result = { overall };
  if (includeGoal && goal) {
    result.goal = activeOnly && overall.status === 'estimated'
      ? overall : forecast(owned, ownRounds, unavailable, now, pace);
  }
  return result;
}
module.exports = { completionEstimates };
