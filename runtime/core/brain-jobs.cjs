'use strict';

// Use the same priority for a notification and the subsequent claim. The
// alert id returned by claim is the only target for a recovery request.
function attention(p) {
  if (p.recovery) return null;
  return require('./scope-recovery.cjs').job(p) || require('./brain-attention.cjs').job(p);
}

function next(p) {
  if (p.recovery) return null;
  return attention(p) || require('./stage-review.cjs').job(p) || require('./planning.cjs').job(p);
}

function guidance(alertId) {
  return '用本端大脑凭据执行 recovery-preview --alert-id ' + alertId +
    '，核对目标、原始指令、差异与回执。读取 references/recovery.md，按预览执行 recover --file，不索取管理凭据。' +
    '任务内故障由大脑处理。可修订自己制定的范围，整体计划获批不改变约束来源。只有确实冲突的用户硬性要求或缺失的外部授权才需询问，已有明确授权直接沿用。' +
    '修代码选 retry-worker，仅审核环境恢复且原提交有效才选 retry-review。冻结范围需变更时用 rebuild。仅当前任务日志新增记录时逐行核对事件后用 approve-log。' +
    '不确定状态先只读核实旧进程及回执，超时不代表已停止。核实下一次派发或结算状态，queued 时等待所列条件，不重复重置。';
}

module.exports={attention,next,guidance};
