// Stage-aware task presentation. Does not change scheduling or task state.
const terminal = task => ['accepted', 'resolved'].includes(task.state);
const stateLabels = { ready:'待执行', running:'执行中', review_ready:'待初审', reviewing:'初审中', accepted:'已验收', resolved:'已由后续任务解决', blocked:'阻塞', uncertain:'需核实' };
const tones = {
  ready:'queue', queued:'queue', unclaimed:'queue', prepared:'queue', waiting:'queue', collecting:'queue',
  running:'run', active:'run', busy:'run', sending:'run', started:'run', claimed:'run',
  review_ready:'review-wait', reviewing:'review', preparing:'review-wait', final:'final', planning:'final', other:'final', troubleshooting:'warn',
  accepted:'good', passed:'good', held:'good', completed:'good', settled:'good', joined:'good', recent:'good', sent:'good',
  resolved:'teal', armed:'teal', listening:'teal', wait:'teal',
  paused:'warn', pending:'warn', configuring:'warn', repair:'warn', uncertain:'warn', not_parked:'warn', stale:'warn',
  blocked:'error', unreachable:'error', error:'error', failed:'error', stalled:'error'
};
export const statusTone = state => 'tone-' + (Object.hasOwn(tones, state) ? tones[state] : 'neutral');

export function endpointName(connection) {
  const role = connection.role === 'worker' ? '执行员 ' + (connection.workerId || 'default')
    : connection.role === 'reviewer' ? '小脑初审' : connection.role === 'ui_reviewer' ? 'UI 设计审核员' : '大脑';
  return [connection.provider?.toUpperCase(), role].filter(Boolean).join(' · ');
}

// The monitor reports dispatched attempts before a member claims them. Host activity
// and standby authorization alone do not establish ownership of a task.
function currentWork(project, tasks, rounds) {
  const byAttempt = new Map(rounds.filter(r => r.attempt && !r.attempt.settled).map(r => [r.attempt.id, r]));
  const items = [];
  const waiting = project.uiReview?.pending?.waitingForDesigner && project.uiReview.pending;
  if (waiting) {
    const task = tasks.get(waiting.taskId);
    const designer = project.connections?.find(c => c.role === 'ui_reviewer');
    items.push({connection:designer || {role:'ui_reviewer',binding:'ui_reviewer'},phase:'paused',claimed:false,ui:true,
      label:'等待设计师接入',subject:waiting.scope==='stage' ? '整合版 · '+waiting.roundId : [waiting.taskId,task?.title].filter(Boolean).join(' · '),
      taskIds:[waiting.taskId]});
  }
  for (const c of project.connections || []) {
    for (const active of c.active || []) {
      if (waiting && active.attemptId===waiting.attemptId) continue;
      const round = c.role === 'brain' && byAttempt.get(active.attemptId), task = tasks.get(active.taskId);
      const preparing = round?.state === 'preparing', blocked = round?.state === 'blocked';
      const claimed = !!active.claimed && !preparing && !blocked;
      const phase = blocked ? 'blocked' : preparing ? 'preparing' : !claimed ? 'unclaimed'
        : c.role === 'worker' ? 'running' : ['reviewer','ui_reviewer'].includes(c.role) ? 'reviewing' : 'final';
      const ui = project.uiReview?.pending;
      const label = ui && ui.attemptId===active.attemptId ? (claimed?'':'待领取 · ')+({ui_evidence:'补充画面',ui_review:ui.scope==='stage'?'整体 UI 审核':'UI 审核',ui_decision:'UI 裁决'})[ui.kind] : ({ blocked:'终审受阻', preparing:'准备终审', unclaimed:'待领取', running:'执行中', reviewing:'初审中', final:'终审中' })[phase];
      const ids = round ? (round.reviewTaskIds || round.members.map(m => m.taskId)).filter(id => tasks.get(id)?.stageId === round.stageId)
        : task ? [task.id] : [];
      items.push({ connection:c, phase, label, claimed, ...(ui && ui.attemptId===active.attemptId?{ui:true}:{}), taskIds:ids, stageId:round?.stageId, stageAttempt:round?.attempt,
        subject:round ? `${round.stageId} · ${round.milestone || round.id}` : task ? `${task.id} · ${task.title}` : active.taskId });
    }
    if (c.role !== 'brain') continue;
    for (const a of project.usage?.activityGroups || []) {
      if (a.endedAt || !c.clientId || a.clientId !== c.clientId) continue;
      const task = a.kind === 'troubleshooting' && (project.tasks || []).find(t => t.attention?.id && a.source === 'attention:' + t.attention.id);
      items.push({ connection:c, phase:a.kind, claimed:true, label:({ planning:'规划中', troubleshooting:'排障中' })[a.kind] || '处理中',
        taskIds:task ? [task.id] : [], subject:task ? `${task.id} · ${task.title}` : '' });
    }
  }
  return items.sort((a, b) => Number(b.claimed) - Number(a.claimed));
}

export function reviewStatus(round) {
  if (!round) return { key:'draft', text:'需大脑终审 · 未登记阶段' };
  if (round.waitingForDesigner) return {key:'paused', text:'等待设计师接入'};
  if (round.verdict === 'pass') return { key:'passed', text:'大脑终审通过' };
  if (round.verdict === 'blocked') return { key:'blocked', text:'大脑终审受阻' };
  if (round.round > 1 && round.state === 'collecting') return { key:'repair', text:'待补修后大脑复审' };
  if (round.state === 'completed') return { key:'repair', text:'大脑退回 · 待补修复审' };
  return { key:round.state, text:({ ui_review:'整合版 UI 审核中', reviewing:'大脑终审中', ready:'待大脑领取终审', preparing:'准备大脑终审', blocked:'大脑终审受阻' })[round.state] || '需大脑阶段终审' };
}

export function buildBoard(project = {}) {
  const tasks = project.tasks || [], byId = new Map(tasks.map(t => [t.id, t]));
  const rounds = (project.reviewStages?.rounds || []).filter(r => r.state !== 'reset');
  const work = currentWork(project, byId, rounds), workByTask = new Map();
  for (const item of work) for (const id of item.taskIds) {
    if (!workByTask.has(id)) workByTask.set(id, item);
  }
  const inFlight = new Set([...workByTask.keys(), ...tasks.filter(t => ['running','reviewing'].includes(t.state)).map(t => t.id)]);
  const stages = new Map();
  for (const round of rounds) {
    const group = stages.get(round.stageId) || { id:round.stageId, rounds:[], taskIds:new Set() };
    group.rounds.push(round); group.latest = round;
    for (const id of round.reviewTaskIds || round.members.map(m => m.taskId)) {
      if (byId.get(id)?.stageId === round.stageId) group.taskIds.add(id);
    }
    stages.set(group.id, group);
  }
  const edges = [], missing = [], children = new Map(tasks.map(t => [t.id, []]));
  const indegree = new Map(tasks.map(t => [t.id, 0])), rank = new Map(tasks.map(t => [t.id, 0]));
  for (const task of tasks) for (const id of new Set(task.dependsOn || [])) {
    if (!byId.has(id)) { missing.push({ from:id, to:task.id }); indegree.set(task.id, indegree.get(task.id) + 1); continue; }
    edges.push({ from:id, to:task.id }); children.get(id).push(task.id);
    indegree.set(task.id, indegree.get(task.id) + 1);
  }
  const queue = tasks.filter(t => indegree.get(t.id) === 0).map(t => t.id);
  for (let i = 0; i < queue.length; i++) for (const id of children.get(queue[i])) {
    rank.set(id, Math.max(rank.get(id), rank.get(queue[i]) + 1));
    indegree.set(id, indegree.get(id) - 1); if (!indegree.get(id)) queue.push(id);
  }
  const unresolved = tasks.filter(t => indegree.get(t.id) > 0).map(t => t.id);
  const layers = [];
  for (const task of tasks) if (!indegree.get(task.id)) (layers[rank.get(task.id)] ||= []).push(task.id);
  const reviews = new Map(tasks.map(t => [t.id, reviewStatus(stages.get(t.stageId)?.latest)]));
  const { counts, progress } = summarizeTasks(project, tasks, stages);
  return { tasks, byId, stages:[...stages.values()], edges, missing, unresolved, layers, reviews, work, workByTask, inFlight, counts, progress };
}

// Both tabs use the same unfiltered snapshot. An initial review alone never
// earns completion credit. Catalog cards have totals but no per-task records.
export function completionPercent(complete, total) {
  if (!total) return null;
  return complete === total ? 100 : Math.min(99, Math.round(complete * 100 / total));
}

function summarizeTasks(project, tasks, stages) {
  const counts = { total:tasks.length, accepted:0, resolved:0, complete:0, brain:0, attention:0 };
  const current = project.goals?.find(g => g.id === project.activeGoalId);
  const goal = current ? { title:current.title, total:current.taskCount, complete:current.completedTaskCount, held:0 } : null;
  let held = 0;
  for (const task of tasks) {
    if (terminal(task)) {
      counts[task.state]++;
      counts.complete++;
      continue;
    }
    if (stages.has(task.stageId)) counts.brain++;
    if (task.state === 'blocked' || task.state === 'uncertain') counts.attention++;
    if (task.stageHeld) {
      held++;
      if (goal && task.goalId === current.id) goal.held++;
    }
  }
  const overall = { total:counts.total, complete:counts.complete, held };
  if (goal) {
    if (current.state === 'blocked') goal.status = '已阻塞';
    else if (project.paused) goal.status = '已暂停';
    else if (goal.total && goal.complete === goal.total) goal.status = '待收尾';
  }
  return { counts, progress:{ overall, goal } };
}

function localFinish(ms, now) {
  const date = new Date(ms), today = new Date(now);
  const hm = [date.getHours(), date.getMinutes()].map(x => String(x).padStart(2, '0')).join(':');
  if (date.toDateString() === today.toDateString()) return '今天 ' + hm;
  const year = date.getFullYear() === today.getFullYear() ? '' : date.getFullYear() + '年';
  return year + (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + hm;
}

function timeLeft(ms) {
  if (ms < 60000) return '不足 1 分钟';
  const minutes = Math.ceil(ms / 60000);
  const parts = [[Math.floor(minutes / 1440), '天'], [Math.floor(minutes / 60) % 24, '小时'], [minutes % 60, '分钟']];
  return '约 ' + parts.filter(([amount]) => amount).slice(0, 2).map(([n, unit]) => n + ' ' + unit).join(' ');
}

const estimateStates = {
  paused:'已暂停，恢复后重新预估', blocked:'等待解除阻塞后重新预估',
  waiting:'开始后预估完成时间', offline:'服务离线，暂不预估',
  insufficient:'暂无有效耗时样本，暂不预估', empty:''
};

export function estimateText(estimate, now, connected = true) {
  if (!connected) return ['同步中断，估时已暂停'];
  if (!estimate) return ['当前服务未提供估时数据'];
  if (estimate.status === 'done') {
    return estimate.completedAt ? ['任务已完成', '实际完成 ' + localFinish(estimate.completedAt, now)] : ['任务已全部完成'];
  }
  if (estimate.status !== 'estimated') return [estimateStates[estimate.status] || '暂无预估'];
  const { remainingMs, runningSince, runningBudgetMs } = estimate;
  const elapsed = runningSince ? Math.max(0, now - runningSince) : 0;
  const left = remainingMs - elapsed;
  if (left <= 0 || (runningBudgetMs && elapsed >= runningBudgetMs)) {
    return ['本轮已超出历史均值，等待进度更新'];
  }
  return ['预计剩余 ' + timeLeft(left), '预计完成 ' + localFinish(now + left, now)];
}

// The timer touches only the changing text. Replacing the whole card would
// lose keyboard focus, selections and pending confirmation buttons.
const forecasts = new WeakMap();
function updateEstimate(row, now, connected) {
  const estimate = forecasts.get(row);
  const [remaining, finish] = estimateText(estimate, now, connected);
  const source = estimate?.source === 'goal' ? '当前目标' : '项目';
  const reference = finish && estimate.samples
    ? `参考${source} ${estimate.samples} 项${estimate.fewSamples ? ' · 样本少' : ''}` : '';
  const parts = [remaining, finish || '', reference];
  for (let i = 0; i < parts.length; i++) {
    const item = row.children[i];
    if (item.textContent !== parts[i]) item.textContent = parts[i];
  }
}

export function tickEstimates(root, now, connected) {
  for (const row of root.querySelectorAll('.completion-estimate')) updateEstimate(row, now, connected);
}

function estimateRow(estimate) {
  const row = el('div', undefined, 'completion-estimate');
  row.title = '按已完成任务的平均历时估算，仅包含已登记的任务。重叠时段只算一次。等待、返修和新增任务会影响结果。';
  row.append(el('span'), el('span'), el('small'));
  forecasts.set(row, estimate);
  updateEstimate(row, Date.now(), true);
  return row;
}

export function progressMeter(label, data, estimate) {
  const panel = el('div', undefined, 'completion-meter');
  const top = el('div', undefined, 'completion-top');
  top.append(el('strong', label));
  if (data?.title) {
    const title = el('span', data.title, 'completion-name');
    title.title = data.title;
    top.append(title);
  }
  panel.append(top);
  if (data?.status) top.append(el('span', data.status, 'completion-status'));
  if (!data?.total) {
    panel.append(el('span', data ? '暂无任务' : '暂无当前目标', 'completion-empty'));
    return panel;
  }
  const { complete, total, held } = data;
  const percent = completionPercent(complete, total) + '%';
  const count = `已完成 ${complete} / ${total} 项`;
  top.append(el('b', percent, 'completion-percent'));
  const bar = el('progress');
  bar.max = total;
  bar.value = complete;
  bar.setAttribute('aria-label', label);
  bar.setAttribute('aria-valuetext', percent + '，' + count);
  const note = el('div', undefined, 'completion-counts');
  note.append(el('span', count));
  if (held) note.append(el('span', `初审通过，待终审 ${held} 项`, 'completion-held'));
  panel.append(bar, note, estimateRow(estimate));
  return panel;
}

export function renderProgress(root, { overall, goal }, estimates) {
  const signature = JSON.stringify([overall, goal, estimates]);
  if (root.dataset.signature === signature) return;
  root.dataset.signature = signature;
  root.replaceChildren(progressMeter('项目总进度', overall, estimates?.overall), progressMeter('当前目标进度', goal, estimates?.goal));
}

export function matchesTask(task, board, options = {}) {
  const query = (options.query || '').trim().toLocaleLowerCase();
  const text = [task.id, task.title, task.stageId, task.currentWorkerId].join(' ').toLocaleLowerCase();
  return (!query || text.includes(query)) && (!options.goal || task.goalId === options.goal) && (!options.stage || task.stageId === options.stage) &&
    (options.filter === 'inflight' ? board.inFlight.has(task.id) : options.filter === 'active' ? !terminal(task) : options.filter === 'brain' ? !terminal(task) && board.reviews.get(task.id)?.key !== 'draft' : options.filter === 'attention' ? ['blocked','uncertain'].includes(task.state) : true);
}

export const boardMarkup = `
  <section class="board-summary" id="board-summary" aria-label="全部任务进度"></section>
  <section class="panel board-stages"><div class="panel-heading"><div><h2>阶段与大脑终审</h2><p>同一阶段的原任务与补修任务，一起接受整体验收</p></div></div><div id="board-stages"></div></section>
  <section class="panel task-board"><div class="panel-heading"><div><h2>任务全景</h2><p>查看前后依赖，追踪每项任务的审核去向</p></div><span id="task-count" class="subtle" aria-live="polite"></span></div>
  <div class="board-toolbar"><div class="board-views" role="group" aria-label="任务视图"><button type="button" data-board-view="graph" aria-pressed="true">依赖图</button><button type="button" data-board-view="list" aria-pressed="false">任务列表</button></div>
  <input id="task-search" type="search" placeholder="搜索任务、编号或执行员" aria-label="搜索任务">
  <select id="task-goal" aria-label="筛选目标"><option value="">全部目标</option></select>
  <select id="task-stage" aria-label="筛选阶段"><option value="">全部阶段</option></select>
  <select id="task-filter" aria-label="任务显示范围"><option value="all">全部任务</option><option value="inflight">在途任务</option><option value="active">未完成任务</option><option value="brain">阶段内未验收</option><option value="attention">阻塞与异常</option></select>
  <button type="button" id="task-clear">清除筛选</button></div>
  <p class="board-help" id="board-help">箭头表示前置任务 → 后续任务。同层无前后依赖，可并行规划；当前项目仍串行执行。</p>
  <div id="board-selection" class="board-help"></div><div id="board-warning" role="status"></div><div id="tasks"></div><div id="task-detail" class="detail-inline" hidden></div></section>`;

function el(tag, text, cls) {
  const item = document.createElement(tag); if (text !== undefined) item.textContent = text;
  if (cls) item.className = cls; return item;
}
function pill(text, cls = '') { return el('span', text, 'board-pill ' + cls); }
function reviewPill(status) { return pill(status.text, statusTone(status.key === 'reviewing' ? 'final' : status.key)); }
export function taskStatus(task, work) {
  if (terminal(task)) return { key:task.state, text:stateLabels[task.state] };
  if (work?.ui) return {key:work.phase,text:work.label};
  if (task.stageHeld) return { key:'held', text:'初审通过' };
  if (work?.phase === 'unclaimed' && ['running','reviewing'].includes(task.state)) {
    return { key:'unclaimed', text:task.state === 'reviewing' ? '待小脑领取' : '待执行员领取' };
  }
  return { key:task.state, text:stateLabels[task.state] || task.state || '未知' };
}
const progressLabels = { reading:'阅读中', implementing:'实现中', testing:'测试中', 'preparing-report':'整理报告', blocked:'遇到阻塞' };
export function reportText(report) {
  return [progressLabels[report?.stage] || report?.stage, report?.summary].filter(Boolean).join(' · ');
}

// Wall time includes queueing between attempts and waiting for the shared final review.
// A finished task with missing timestamps must never keep accumulating time.
export function taskSpan(task) {
  const start = task.attempts?.[0]?.startedAt;
  const end = task.state === 'resolved' ? task.resolution?.resolvedAt : task.completedAt;
  const pending = !terminal(task) && task.state === 'ready' && !task.attempts?.length;
  return { start, end:terminal(task) ? end : null, live:!terminal(task) && !pending, pending };
}

export function formatElapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':');
}

export function elapsedNode({start, end, live, pending}, now = Date.now()) {
  const from = Date.parse(start);
  const value = el('span', pending ? '未开始' : formatElapsed((live ? now : Date.parse(end)) - from), 'task-elapsed');
  if (live && Number.isFinite(from)) value.dataset.liveStart = String(from);
  return value;
}

export function tickElapsed(root, now) {
  for (const clock of root.querySelectorAll('[data-live-start]')) {
    const text = formatElapsed(now - Number(clock.dataset.liveStart));
    if (clock.textContent !== text) clock.firstChild.data = text;
  }
}

export function taskProgress(task, review, work) {
  const last = task.attempts?.at(-1);
  const active = last && !last.settled && ['running','reviewing'].includes(task.state);
  const phase = terminal(task) ? null : task.stageHeld ? 2
    : ['reviewing','review_ready'].includes(task.state) ? 1
    : ['blocked','uncertain'].includes(task.state) && last?.role === 'reviewer' ? 1 : 0;
  const report = active && last.progress?.stage ? last.progress : null;
  let text = taskStatus(task, work).text;
  if (terminal(task) || work?.ui) return { phase, text, report };
  if (task.stageHeld) text = review?.key === 'collecting' ? '等待同阶段任务完成' : review?.text || '等待阶段终审';
  else if (active && report) text = reportText(report);
  else if (active && (last.claimedAt || last.claimedBy)) text = '已领取，暂无进度上报';
  else if (active) text = task.state === 'reviewing' ? '待小脑领取' : '待执行员领取';
  else if (task.state === 'ready' && task.attempts?.length) text = '等待再次执行';
  else if (task.state === 'blocked' || task.state === 'uncertain') text = [text, task.error].filter(Boolean).join(' · ');
  return { phase, text, report };
}

function progressPanel(task, review, work, now) {
  const { phase, text } = taskProgress(task, review, work);
  const panel = el('div', undefined, 'task-progress');
  const row = el('div', undefined, 'task-timing');
  const duration = el('span', '历时 ');
  duration.append(elapsedNode(taskSpan(task), now));
  duration.title = '从首次派发到验收或解决，含等待、暂停和返修。缺少时间记录时显示横线。';
  row.append(duration);
  if (task.state !== 'resolved') {
    const steps = el('span', undefined, 'task-steps');
    for (const [i, name] of ['执行','初审','终审'].entries()) {
      const done = task.state === 'accepted' || i < phase;
      const step = el('span', name, done ? 'is-done' : '');
      if (i === phase) step.setAttribute('aria-current', 'step');
      steps.append(step);
    }
    row.append(steps);
  }
  const note = el('span', text, 'task-progress-note');
  note.title = text;
  panel.append(row, note);
  return panel;
}

function button(text, action, cls) { const b = el('button', text, cls); b.type = 'button'; b.onclick = action; return b; }

export function renderBoard(root, project, options, actions, board = buildBoard(project)) {
  const get = id => root.querySelector('#' + id);
  const goalSelect = get('task-goal'), savedGoal = goalSelect.value;
  goalSelect.replaceChildren(el('option', '全部目标')); goalSelect.firstChild.value = '';
  for (const goal of project.goals || []) { const option = el('option', goal.title); option.value = goal.id; goalSelect.append(option); }
  goalSelect.value = (project.goals || []).some(goal => goal.id === savedGoal) ? savedGoal : '';
  goalSelect.hidden = !project.goals?.length;
  options = { ...options, goal: goalSelect.value };
  const { counts } = board, stageSelect = get('task-stage'), savedStage = stageSelect.value;
  stageSelect.replaceChildren(el('option', '全部阶段'));
  stageSelect.firstChild.value = '';
  for (const s of board.stages) { const o = el('option', s.latest.milestone + ' · ' + s.id); o.value = s.id; stageSelect.append(o); }
  stageSelect.value = board.stages.some(s => s.id === savedStage) ? savedStage : '';
  options = { ...options, stage:stageSelect.value };
  const summary = get('board-summary'); summary.replaceChildren();
  for (const [title, value, note] of [['全部任务', counts.total, '包含原任务、补修及未登记草案'], ['已验收', counts.accepted, `另有 ${counts.resolved} 项由后续任务解决`], ['阶段内未验收', counts.brain, '包含待执行、初审和终审中的任务'], ['阻塞与异常', counts.attention, '需要处置后继续推进']]) {
    const item = el('div', undefined, 'board-metric'); item.append(el('span', title), el('strong', value), el('small', note)); summary.append(item);
  }
  const stages = get('board-stages'); stages.replaceChildren();
  for (const group of board.stages) {
    const r = group.latest, status = reviewStatus(r), item = el('article', undefined, 'board-stage');
    const title = el('div'); title.append(el('strong', r.milestone), el('small', `${group.id} · 第 ${r.round || group.rounds.length} 轮 · ${r.id}`));
    const passed = [...group.taskIds].filter(id => board.byId.get(id)?.stageHeld || terminal(board.byId.get(id))).length;
    item.append(title, reviewPill(status), el('span', `累计 ${group.taskIds.size} 项 · 初审通过/已终结 ${passed} 项 · 本轮 ${r.members.length} 项`, 'board-stage-count'));
    item.append(button('查看任务', () => actions.stage(group.id), 'board-link'));
    if (r.issues?.length) item.append(el('p', `${r.issues.length} 个终审问题：${r.issues.map(i => i.message).join('；')}`, 'board-stage-issues'));
    stages.append(item);
  }
  if (!board.stages.length) stages.append(el('p', '尚未登记阶段。任务草案纳入阶段后，将统一交由大脑终审。', 'board-help'));
  const matching = new Set(board.tasks.filter(t => matchesTask(t, board, options)).map(t => t.id));
  get('task-count').textContent = `全部 ${counts.total} 项 · 匹配 ${matching.size} 项`;
  root.querySelectorAll('[data-board-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.boardView === options.view)));
  const selection = get('board-selection'); selection.replaceChildren();
  if (board.byId.has(options.selected)) {
    selection.append(el('span', '已选中 ' + options.selected + ' · ' + board.byId.get(options.selected).title + ' '), button('查看审核详情', () => get('task-detail').scrollIntoView({ block:'start' }), 'board-link'));
  }
  const warning = get('board-warning'); warning.replaceChildren();
  if (board.missing.length) warning.append(el('p', '缺失前置任务：' + board.missing.map(e => `${e.from} → ${e.to}`).join('；'), 'board-error'));
  if (board.unresolved.length) warning.append(el('p', '以下任务因循环、缺失前置或受其影响，无法分层：' + board.unresolved.join('、'), 'board-error'));
  const focusedId = document.activeElement?.closest('.board-task')?.dataset.taskId;
  const container = get('tasks'), scrollLeft = container.scrollLeft, scrollTop = container.scrollTop;
  container.tabIndex = options.view === 'graph' ? 0 : -1;
  container.setAttribute('aria-label', options.view === 'graph' ? '任务依赖图，可横向滚动查看后续任务' : '任务列表');
  container.className = options.view === 'graph' ? 'board-graph-scroll' : 'board-list'; container.replaceChildren();
  if (!counts.total) { container.append(el('div', '尚无任务。大脑登记完整计划后，这里显示全部任务和依赖关系。', 'empty')); return board; }
  if (!matching.size) container.append(el('p', '没有匹配的任务。可清除筛选查看全部任务。', 'board-help'));
  const related = new Set([options.selected]);
  for (const e of board.edges) if ([e.from, e.to].includes(options.selected)) { related.add(e.from); related.add(e.to); }
  function card(id, graph) {
    const task = board.byId.get(id), review = board.reviews.get(id);
    const current = board.workByTask.get(id), status = taskStatus(task, current);
    const item = el('article', undefined, 'board-task ' + statusTone(current?.phase || status.key) + (current?.claimed ? ' is-working' : '') + (id === options.selected ? ' is-selected' : '') + (!matching.has(id) ? ' is-filtered' : '') + (options.selected && related.has(id) ? ' is-related' : ''));
    item.dataset.taskId = id;
    const heading = button(undefined, () => actions.select(id), 'board-task-heading');
    heading.append(el('small', id), el('strong', task.title)); heading.title = `${id} · ${task.title}`;
    heading.setAttribute('aria-label', `查看任务 ${id}：${task.title}`); item.append(heading);
    const badges = el('div', undefined, 'board-task-badges'); badges.append(pill(status.text, statusTone(status.key)), reviewPill(review)); item.append(badges);
    const meta = current ? `${current.label} · ${endpointName(current.connection)}` : `${task.stageId || '未登记阶段'} · 执行员 ${task.currentWorkerId || 'default'}`;
    const owner = el('small', meta, 'board-task-meta' + (current ? ' work-owner' : '')); owner.title = meta; item.append(owner);
    item.append(progressPanel(task, review, current, options.now));
    if (graph) { const deps = el('small', '前置：' + ((task.dependsOn || []).join('、') || '无'), 'board-task-meta'); deps.title = deps.textContent; item.append(deps); }
    if (!graph) {
      const deps = el('div', undefined, 'board-dependencies'); deps.append(el('span', '前置：'));
      for (const dep of task.dependsOn || []) deps.append(byLink(dep));
      if (!task.dependsOn?.length) deps.append(el('span', '无'));
      const next = board.edges.filter(e => e.from === id).map(e => e.to); deps.append(el('span', '后续：'));
      for (const dep of next) deps.append(byLink(dep)); if (!next.length) deps.append(el('span', '无')); item.append(deps);
      const buttons = actions.taskActions?.(task); if (buttons) item.append(buttons);
    }
    return item;
  }
  function byLink(id) { return board.byId.has(id) ? button(id, () => actions.select(id), 'board-link') : el('span', id + '（缺失）', 'board-error'); }
  if (options.view === 'list') for (const t of board.tasks) { if (matching.has(t.id)) container.append(card(t.id, false)); }
  else {
    const layers = [...board.layers]; if (board.unresolved.length) layers.push(board.unresolved);
    const cardHeight = 222, pitch = cardHeight + 24;
    const width = layers.length * 316 + 32, height = Math.max(...layers.map(l => l.length), 1) * pitch + 64;
    const canvas = el('div', undefined, 'board-canvas'); canvas.style.width = width + 'px'; canvas.style.height = height + 'px';
    const positions = new Map();
    layers.forEach((ids, col) => {
      const unresolved = col === layers.length - 1 && board.unresolved.length;
      const label = el('div', (unresolved ? '依赖异常' : `依赖层 ${col + 1}`) + ` · ${ids.length} 项` + (ids.length > 1 && !unresolved ? ' · 可并行规划' : ''), 'board-layer'); label.style.left = 24 + col * 316 + 'px'; canvas.append(label);
      ids.forEach((id, row) => { const x = 24 + col * 316, y = 52 + row * pitch, item = card(id, true); item.style.height = cardHeight + 'px'; item.style.left = x + 'px'; item.style.top = y + 'px'; positions.set(id, { x, y }); canvas.append(item); });
    });
    const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'); svg.setAttribute('width', width); svg.setAttribute('height', height); svg.setAttribute('aria-hidden', 'true');
    for (const edge of board.edges) {
      const from = positions.get(edge.from), to = positions.get(edge.to); if (!from || !to) continue;
      const x1 = from.x + 264, y1 = from.y + cardHeight / 2, x2 = to.x - 4, y2 = to.y + cardHeight / 2;
      const path = document.createElementNS(ns, 'path'), tip = document.createElementNS(ns, 'path');
      path.setAttribute('d', `M ${x1} ${y1} C ${x1 + 28} ${y1}, ${x2 - 28} ${y2}, ${x2} ${y2}`);
      tip.setAttribute('d', `M ${x2 - 6} ${y2 - 4} L ${x2} ${y2} L ${x2 - 6} ${y2 + 4}`);
      for (const p of [path, tip]) { p.setAttribute('class', 'board-edge' + ([edge.from, edge.to].includes(options.selected) ? ' is-highlighted' : '')); svg.append(p); }
    }
    canvas.prepend(svg); container.append(canvas);
  }
  container.scrollLeft = scrollLeft; container.scrollTop = scrollTop;
  if (focusedId) [...container.querySelectorAll('.board-task')].find(e => e.dataset.taskId === focusedId)?.querySelector('.board-task-heading')?.focus({ preventScroll:true });
  return board;
}
