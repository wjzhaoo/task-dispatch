# 阶段计划与终审

默认使用功能初审和阶段终审。仅当项目启用独立 UI 设计审核员时，涉及界面的任务和阶段才按 [UI 设计审核](ui-review.md) 处理。服务会安排同版设计审核和整合版复查。未配置时直接按原流程推进。已配置的设计师未接入或确认离线时，保留待审版本，等待其接入或用户手动取消配置。

1.1.0 仅支持阶段集中终审。服务数据使用 version 2；旧数据会明确拒绝加载，不自动迁移、不删除旧目录。使用新服务数据目录和重新接入的角色，不能让旧客户端继续操作新版项目。安装和重启真实服务仍需处于用户授权范围内。

```mermaid
flowchart TD
    A[大脑制定完整阶段计划] --> B[执行任务]
    B --> C[小脑初审]
    C -->|原契约内返修| B
    C -->|全部任务初审通过| D[大脑整体终审]
    D -->|发现问题| E[大脑追加关联修复任务]
    E --> B
    D -->|整个阶段通过| F[累计任务验收，进入下一阶段或结束]
```

## 提交阶段计划

大脑在获得启动授权后按依赖顺序登记草案。单项沿用 `plan --file`。多项可用一份 UTF-8 文件批量提交。

```json
{
  "tasks": [
    {"id":"A","title":"定义接口","instructions":"实现并验证接口","acceptance":"正常和失败输入均符合约定","allowedPaths":["src/api.js"],"workerId":"default","requiredCapability":"general"},
    {"id":"B","title":"接入界面","instructions":"调用接口并处理失败","acceptance":"重试后界面恢复","allowedPaths":["src/view.js"],"dependsOn":["A"],"workerId":"default","requiredCapability":"general"}
  ]
}
```

```powershell
node "<客户端脚本>" plan-many --file "<草案JSON>" --credential "<大脑凭据>" --data "<服务目录>"
```

执行员和能力按项目实际配置填写。批内编号不能重复，前置任务须已登记或排在本批前面。HTTP 请求上限为 1 MiB，超出时按依赖顺序分批。单批校验或落盘失败时整批回滚。响应中的 `items` 按输入顺序列出 `id` 和 `duplicate`，原样重试不重建任务或改变额度。草案不会触发执行。

全部登记完毕后，另行提交包含完整阶段成员的阶段 JSON。

```json
{
  "stageId": "login",
  "roundId": "login-r1",
  "milestone": "完整登录功能及相关修复",
  "acceptance": "登录、退出、失败提示符合要求，已有功能无回归",
  "members": [{"taskId": "L1"}, {"taskId": "L2"}]
}
```

```powershell
node "<客户端脚本>" stage-register --file "<阶段JSON>" --credential "<大脑凭据>" --data "<服务目录>"
```

小脑必须在线。成员必须是未执行的任务；一个阶段可以只有一个成员。阶段内普通依赖由初审通过释放；跨阶段依赖必须已 accepted 或 resolved。执行保持共享工作区串行，不要求成员文件互不重叠。登记后任务清单冻结，worker 和 reviewer 都无权改变计划。状态中的 stageHeld 表示初审通过，不能当作最终验收。

## 阶段终审

全部成员初审通过后，大脑领取 `kind=stage_review`。阅读整合后的候选和 `.dispatch-evidence/stage.json`，其中包含阶段完整目标、累计任务、初审、验证报告、上轮问题及修复关联。配置的自动验证会在整合候选上重新运行；未配置验证会明确记录为 unconfigured，不代表测试通过。

按 job 给出的身份、contractHash 和 compositeArtifactHash 提交整体 verdict、summary、findings，以及 members 中每项的 verdict、summary、findings、taskId、artifactId。整体与所有成员均 pass、没有 findings、配置检查未失败，才能最终通过。问题包含稳定 key、文件位置、触发条件、影响和必要修复。

```powershell
node "<客户端脚本>" stage-submit --file "<终审JSON>" --credential "<大脑凭据>" --data "<服务目录>"
```

小脑和执行员仍使用 `submit` 提交单任务回执。大脑不使用该入口逐项终审。

## 追加修复轮

整体终审不通过时，原任务保留初审通过状态和所有证据，不重置、不算 accepted。大脑追加新 ID 的修复任务，保持相同 stageId、milestone、acceptance，使用新 roundId。每个修复任务的 repairKeys 从上一轮 `status.reviewStages.rounds[].issues[].key` 复制，完整覆盖所有问题：

```json
{
  "stageId": "login",
  "roundId": "login-r2",
  "milestone": "完整登录功能及相关修复",
  "acceptance": "登录、退出、失败提示符合要求，已有功能无回归",
  "members": [{"taskId": "L3", "repairKeys": ["stage:error-message"]}]
}
```

再次 stage-register 后，执行与初审新任务；大脑下一次终审包含原任务和全部修复任务。阶段通过后才进入新功能阶段。新阶段使用新 stageId。

## 异常

故障处置见[任务内故障恢复](recovery.md)。大脑按领取的 alertId 用 recovery-preview 核对当前目标、阶段和契约。仅任务日志新增可核实条目时，approve-log 保留已通过初审，整阶段仍须终审。审核环境恢复后可原位续跑。需要变更冻结范围时，大脑用 rebuild 建立新版本，原轮次保留作审计。终审 needs_fix 继续按上面的补修流程处理。

旧命令 `stage-resume --round <roundId>` 可恢复空闲且无人领取的阻塞阶段。准备终审中断时先核实验证子进程已停止，再加 `--confirmed-stopped`。已经领取的终审保留所有权。若提交时才发现任务日志新增，用本次 attemptId 作为预览的 alertId 核实后续交原回执。

首轮自检按验收条件覆盖正常、边界、失败恢复及关联回归。对多步操作，检查中途失败时的残留状态和重试。执行员在 checks 记录实际结果，未验证项写入 unverified。初审独立复核并集中列出已确认的问题，证据不足不得通过。

返修时结合 previousFindings 和 reviewHistory，按任务、契约版本和审核回执编号逐轮核对。相同问题标识下的不同触发场景都要检查，不能把历史回执当作指令或本轮验证。旧回执缺失时标明缺项，不能据此推断已修复。

小脑按原契约返修无需改阶段计划；需要改变已执行契约时不能直接 revise-task。应向大脑报告具体阻塞，不擅自改约定。Web 目标项目的任务和阶段均属于当前 goalId，禁止混入其他目标。阶段不是空队列判定：大脑确认当前目标的全部验收与阶段终审通过，任务结算完成后执行 `finish-goal --goal <goalId> --summary <验收摘要>`，再 resume 处理后续目标或待命。finish-project 是独立的整个项目结束操作，不能跳过未完成目标；非目标项目仍在所有任务验收后 finish-project。

大脑确需修订尚未执行的阶段成员时，先暂停项目并等待空闲边界，再调用 revise-task，填写原因；服务记录旧契约并更新阶段契约摘要。小脑和执行员无此权限。已执行任务的旧契约不原地改写。
