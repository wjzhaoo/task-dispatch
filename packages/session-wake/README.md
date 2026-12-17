# session-wake

在 Node.js 项目里绑定已有的 AI 会话，重启后通过同一个业务键向原会话投递通知。包内包含七个平台的适配器，使用 CommonJS 和 Node.js 内置模块。需要 Node.js 22 或以上版本，使用 OpenCode 时建议 22.13 或以上。

## 先运行离线示例

在仓库根目录运行 `node packages/session-wake/example.cjs`。示例使用模拟宿主和内存存储。第一次会打印一条收件记录，重新创建实例后再次提交相同消息会打印“恢复后已去重 true”。无需启动宿主或安装依赖。

其他项目可以复制整个 `session-wake` 目录后使用 `require('./session-wake')`，也可以运行 `npm install /本地路径/packages/session-wake` 后使用 `require('session-wake')`。宿主应用和各自的桥接插件需在运行环境中准备好。

## 绑定并发送

下面的示例会给真实 Codex 会话发送消息。首次运行时，在目标会话的工作区内执行，确保宿主已提供 `CODEX_THREAD_ID`。后续启动使用同一个数据目录，省去绑定步骤。

```js
const {createSessionWake} = require('./session-wake');

async function main() {
  const sessions = createSessionWake({dataDir:'./data/sessions'});
  try {
    if (!sessions.getBinding('designer')) {
      await sessions.bind({
        key:'designer',
        provider:'codex',
        workspace:process.cwd(),
        sessionId:process.env.CODEX_THREAD_ID
      });
    }
    const result = await sessions.wake('designer', {
      id:'design-001',
      message:'新的设计需求已准备好，请继续处理。'
    });
    console.log(result.status, result.reason || result.error || '');
  } finally {
    await sessions.close();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
```

一次调用只尝试投递一次。调用方负责安排下一次检查和决定业务何时完成。相同业务消息应一直使用相同的 `id` 和正文。

```mermaid
flowchart TD
    A[提交消息] --> B{已有成功回执}
    B -->|有| C[返回已送达]
    B -->|无| D[核对会话与工作区]
    D --> E{用户历史含完整标识}
    E -->|是| C
    E -->|否| F{上次投递结果不明}
    F -->|是| G[保留不确定状态，等待核实]
    F -->|否| H{宿主允许接收}
    H -->|否| I[返回待重试]
    H -->|是| J[保存发送中记录并复查绑定]
    J --> K[投递到原会话]
    K -->|确认接收| C
    K -->|确定拒收且可重试| I
    K -->|超时或回执丢失| G
```

| `wake` 的 `status` | 调用方如何处理 |
| --- | --- |
| `sent` | 宿主已确认接收，或已在用户历史找到完整标识。`duplicate:true` 表示复用回执，`reconciled:true` 表示从历史确认。业务处理结果由项目跟踪。 |
| `pending` | 宿主忙、状态不可用、同一实例正在向该绑定发送其他消息，或适配器明确允许重试。稍后用原 ID 和原文再次调用。 |
| `uncertain` | 可能已送达。再次调用同一消息只核对历史，不重新发起发送。宿主不提供历史或标识已超出查询范围时，需人工核对原会话。 |
| `cancelled` | 读取期间绑定或投递资格发生变化。先检查当前绑定及已有投递结果。 |

参数错误、绑定冲突、宿主读取失败、身份不匹配和存储失败会抛出异常。发送前会先写入 `sending`。如果发送成功但最后一次写盘失败，恢复时会依据这条记录核对历史。不要通过换 ID 绕过不确定状态。

## 接口

| 调用 | 行为 |
| --- | --- |
| `await sessions.discover({provider, workspace, invitationId})` | 仅查询显式指定的平台。只在当前工作区唯一匹配时返回 `identified:true` 和会话信息。其余情况检查 `reason` 与 `checks`。 |
| `await sessions.bind({key, provider, workspace, sessionId, turnId?, model?, descriptorPath?})` | 核验后保存，返回绑定信息。同一平台的同一个会话仅能绑定一个键。更换会话前先解绑。 |
| `sessions.getBinding(key)`、`sessions.list()` | 同步读取本地绑定。单个键不存在时返回 `undefined`。 |
| `sessions.unbind(key)` | 同步解除绑定并返回是否删除。已进入宿主的请求无法撤回。 |
| `await sessions.status(key)` | 读取宿主，核验会话和目录，返回绑定信息、`reachable` 与 `status`，例如 `idle`、`active`、`unknown`。 |
| `await sessions.wake(key, {id, message})` | 返回 `key`、`id`、`marker`、`status` 及适用的诊断信息。 |
| `await sessions.close()` | 停止接收新操作，等待正在进行的调用结束，释放用过的适配器和存储。可重复调用。 |

### 通过邀请发现会话

发起方用 `require('node:crypto').randomUUID()` 生成一次性 `invitationId`，调用包导出的 `invitationMarker(invitationId)` 获取标识。只把完整标识放入目标会话的一条用户消息中。接收方可以这样使用结果。

```js
const found = await sessions.discover({provider, workspace, invitationId});
if (!found.identified) throw Error(found.nextInstruction);
await sessions.bind({...found, key:'designer'});
```

邀请只用于定位会话。权限、授权时机和任务交接由调用方决定。适配器兼容已有 `TASK-DISPATCH-INVITE` 和 `TASK-DISPATCH-WAKE` 消息格式，业务项目无需生成派单任务或管理角色。

## 平台前置条件

直接提供会话 ID 始终可用，前提是宿主可达且会话能通过核验。禁止使用 `provider:'auto'`，连接失败时不会改投其他平台。

| 平台 | 本机要求与限制 |
| --- | --- |
| `codex` | Windows Codex Desktop 需要提供兼容的本地工具管道。显式传入回合 `turnId`，或从 `CODEX_HOME/sessions` 中对应会话最新的日志解析。邀请发现只检查 `CODEX_THREAD_ID` 指定会话的近期用户消息。 |
| `mimo` | Xiaomi MiMo Desktop 的本地 API 和发现文件需可用。优先使用传入的 `model`，否则读取会话已有的 `provider/model`。缺少初始事件时可能返回 `unknown`，此时允许尝试投递，仍需从用户历史确认接收。 |
| `qoder` | Qoder 或 QoderCN 需要已安装并启动兼容的 `task-dispatch-bridge`。通过邀请发现还需用户提示词钩子，握手记录有效期为 30 分钟。建议把发现结果完整传给 `bind`，以固定对应桥接路径。旧版状态接口只报告会话 ID 和状态，直接绑定时依赖调用方提供正确的工作区。桥接不提供完整历史。别名为 `qodercn`、`qoder-cn`。 |
| `opencode` | 需要 OpenCode 2.x 的会话数据库、原生 CLI 与 Node.js 内置 SQLite。可用 `TASK_DISPATCH_OPENCODE_DB`、`TASK_DISPATCH_OPENCODE_CLI` 指定路径。回执以数据库中的用户消息为准。别名为 `open-code`。 |
| `codearts` | 需要可用的项目桥接及本机 `.codeartsdoer/task-dispatch` 下的发现文件。别名为 `codeartsdoer`。 |
| `antigravity` | 在 Antigravity 宿主内启用 `adapters/antigravity-sidecar.cjs`，由宿主提供连接信息。使用真实会话 UUID，邀请发现需 `ANTIGRAVITY_CONVERSATION_ID`。沿用原会话模型。 |
| `dsh` | 需要 DeepSeek Harness Desktop 的本地服务和用户凭据。Windows 可自动定位唯一服务，其他系统或多个实例时用 `DSH_WEB_URL` 指定本机地址。沿用原会话模型。 |

## 配置与存储

- `dataDir` 与 `store` 二选一。内置存储在 `dataDir/session-wake.json` 保存绑定和投递记录。相对路径按进程工作目录解析，跨进程使用时建议传绝对路径。
- 每次更新先完成临时文件写入与同步，再原子替换目标。短时写锁只覆盖本地事务。若进程在写入时异常退出并遗留 `session-wake.json.lock`，先核对文件中的 PID，确认没有写入进程后再清理遗留锁。损坏的状态文件会报错，不会自动清空。
- 去重范围由业务键、平台、真实会话 ID、工作区路径与消息 ID 共同确定。保存正文摘要和投递状态，不保存消息原文、宿主令牌或会话历史。解绑后保留回执，重新绑定原会话仍可去重。请保护数据目录并按业务需要备份。
- `readTimeoutMs` 默认 15000，`sendTimeoutMs` 默认 30000。相同实例向同一个绑定并发提交同一 ID 会共用一次投递，不同 ID 会返回 `pending` 和 `reason:'in_flight'`。实例没有后台重试队列。
- `autoRepair` 默认关闭。显式设为 `true` 后，可在唤醒遇到适配器能修复的故障时启动或重启 MiMo、Qoder。独立包不会仅凭重启成功重发结果不明的消息。
- `providerOptions` 以规范平台名传入适配器选项，如 `{opencode:{dbPath, cliPath}}`。传入 `adapters` 后仅使用指定的适配器集合。可传映射或实现 `forProvider(name)` 的对象。
- 自定义 `store` 实现同步 `load()` 和 `save(state)`，首次加载返回 `undefined`，保存应原子完成。多个写入者共享存储时还需提供同步 `transaction(fn)`，在独占事务中执行并返回 `fn()` 的结果。可选 `close()` 释放资源。内存示例见 [example.cjs](example.cjs)。

## 增加平台

在 `adapters` 中注册新名称，传入提供 `read` 和 `send` 的对象即可。下面的 `client` 代表项目自己的宿主客户端。

```js
const adapter = {
  async read({threadId}) {
    const session = await client.inspect(threadId);
    return {
      thread:{id:session.id, cwd:session.directory, status:{type:session.state}},
      turns:session.userMessages.map(text => ({
        items:[{type:'userMessage', content:[{text}]}]
      }))
    };
  },
  async send(binding, text) {
    // 所有异步准备完成后，紧贴真正的发送操作检查。
    if (!binding.canSend()) throw Object.assign(Error('绑定已变更'), {safeToRetry:true});
    const receipt = await client.send(binding.threadId, text);
    if (!receipt.accepted) throw Error('未确认送达');
    return {delivered:true};
  }
};
const sessions = createSessionWake({dataDir:'./data/sessions', adapters:{studio:adapter}});
```

从宿主读取真实 ID、绝对工作区与忙闲状态，只有空闲时才报告 `idle`。仅把用户输入映射为 `userMessage`。发送时原样保留开头的完整标识，只有确认送达才正常返回。仅在确定宿主未接收请求时给异常设置 `safeToRetry:true`。

需要轻量核验时可增加 `verify(binding)`，返回与 `read` 一致的会话身份。邀请发现可实现 `discoverInvitation({workspace, invitationId})`，返回匹配的 `{id, directory}` 数组，也可提供 `sessions(workspace)` 与 `messages(session)`。用过的适配器可实现 `close()` 释放连接。
