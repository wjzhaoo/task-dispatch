# Antigravity App（反重力）原会话接入

大脑、初审端和执行员均可选择 `antigravity`。每个角色在 Antigravity App 中打开同一项目目录，使用各自的会话。

## 安装与启用

1. 在 task-dispatch 仓库运行 `node scripts/install.js antigravity --enable-sidecar`。安装器安装技能和 Sidecar，并在 `~/.gemini/config/config.json` 中将 `sidecars.task-dispatch.enabled` 设为 `true`。已安装的环境也可重复运行此命令。移动仓库后需重新安装。
2. 打开 Antigravity App，等待宿主启动 Sidecar。默认情况下，启动后会生成 `~/.gemini/antigravity/sidecar_data/task-dispatch/data/bridge.json`。已打开的宿主通常会自动加载配置，若仍提示 Sidecar unavailable，再重新加载宿主。[Antigravity Sidecar 官方说明](https://antigravity.google/docs/sidecars/)

3. 在项目的 Web 管理台选择 **Antigravity（反重力）**，把该角色的邀请发到目标会话。首次直接接入大脑时，也可以在目标会话的项目目录中执行以下命令。

   ```powershell
   node "<仓库绝对路径>/runtime/desktop-client.cjs" connect --provider antigravity --role brain
   ```

从旧版 task-dispatch 升级时，已运行的项目调度服务需重启一次以加载新适配器。

客户端读取当前会话的 `ANTIGRAVITY_CONVERSATION_ID`。若宿主未注入该变量，追加 `--session-id <当前会话 UUID>`。改绑保留管理台邀请中的 `--invitation-id`。诊断接收端身份时，`discover-session --provider antigravity --invitation-id <邀请 ID>` 只检查当前会话用户消息中的完整邀请标记。

## 待命与唤醒

接入后按回执处理任务。空闲或提交后执行 `resume --credential "<本端凭据路径>"`，返回 `parked:true` 时结束当前回合。服务通过 Sidecar 查询会话 ID、归档状态、运行状态和挂载的工作目录，仅向已绑定的空闲原会话调用 `agentapi send-message`，沿用原模型。收到通知后按角色领取任务，交付仍以调度服务的 `claim` 和 `submit` 记录为准。

```mermaid
sequenceDiagram
    participant D as 调度服务
    participant S as 反重力伴随程序
    participant C as 角色原会话
    D->>S: 核验目标会话与工作区
    S-->>D: 可投递到空闲会话
    D->>S: 发送带唯一标记的通知
    S->>C: 唤醒原会话
    S-->>D: 返回宿主投递回执
    C->>D: 领取任务
    C->>D: 提交结果
```

如果宿主在发送中断开，服务将该次发送标为送达不确定，再从目标会话的 `transcript.jsonl` 核对系统消息中的通知标记。管理台已经显示送达但仍待领取时，应在原会话执行 `resume`。

| 接入提示 | 处理方式 |
| --- | --- |
| Sidecar unavailable | 确认 Antigravity App 正在运行、Sidecar 已启用。使用自定义宿主数据目录时，为调度服务设置同一 `ANTIGRAVITY_APP_DATA_DIR`。 |
| workspace mismatch | 在 Antigravity 中将目标项目目录挂载到该会话，从该目录执行邀请命令。 |
| agentapi metadata lookup failed | 检查 Sidecar 的运行环境。Windows 默认使用当前用户安装的 `resources/bin/language_server.exe`。自定义安装可在 Sidecar 的 `env` 中将 `TASK_DISPATCH_ANTIGRAVITY_LANGUAGE_SERVER` 设为该文件的绝对路径。其他系统默认从 Sidecar 的 PATH 调用 `agentapi`。 |

技能的全局安装路径见 [Antigravity 技能官方说明](https://antigravity.google/docs/skills/)。宿主的 CSRF 令牌由 Sidecar 从环境读取，不需复制到命令、配置或项目凭据中。
