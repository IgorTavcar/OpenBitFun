# OpenBitFun 统一 Agent 委派设计

**用户选谁做主 Agent，谁就负责拆任务和汇总结果。** 内置 Agent 可以把工作交给 ACP Agent。用户直接选用的 ACP Agent 也可以派活。受托的 ACP Agent 在获准时还能继续向下委派。每次委派创建一个独立子任务，结果只交给直接父级。

例如用户直接在 Claude Code 会话里说「修复分页兼容问题，让 Codex 补回归测试」。Claude Code 可以自己改接口，同时请 Codex 写测试。若有符合条件的第三个客户端，Codex 可以将旧客户端行为调查交给它。用户仍在最初的 Claude Code 会话里收到结论。

```text
Claude Code（用户直接选择的 ACP 主 Agent）
├── 修改接口，运行集成测试，向用户汇报
└── Codex（ACP 子 Agent）                  ← Claude Code 领取测试结果
    └── Reviewer（另一个 ACP 子 Agent）   ← Codex 领取调查结果
```

主线的 ACP 会话交接（handoff）用于更换当前对话的主 Agent。委派期间主 Agent 保持不变。两个都支持派活和接活的 ACP Agent 可以在不同任务中互换父子角色。若已有一个 Codex 正在工作，另一次派给 Codex 的任务会得到新会话，不会向原会话插话。独立会话隔离对话上下文，文件仍在同一工作区，父级应明确分配写入范围。

## 本地如何使用

如果 Claude Code 和 Codex 在本机已经能用，在 OpenBitFun 的「ACP 客户端」里启用这两个预设，保持允许作为子 Agent，打开本地工作区并新建会话即可。预设使用各自的 ACP 适配器，沿用客户端已有的登录和模型配置。OpenBitFun 不为委派注入模型、密钥或专用的 Claude 配置目录。

默认自动发现其他已启用且允许接任务的 ACP 客户端。只有需要限制派活范围时才编辑派活方的配置。

| 派活方的配置 | 可委派目标 |
|---|---|
| 省略 `subagent.delegateTo` | 默认发现全部符合权限要求的其他客户端。关闭自身 `subagent.enabled` 后不参与自动互派。 |
| `"delegateTo": ["codex"]` | 只允许 Codex，仍需通过权限检查。可以单独为只做主 Agent 的客户端指定名单。 |
| `"delegateTo": []` | 禁止向外派活。能否接任务仍由 `enabled` 和 `subagent.enabled` 决定。 |

例如，选择 Claude Code，发送「帮我去问问 Codex，让它简单自我介绍下」。有可委派目标时，宿主会在普通请求中提示模型先查目录，通过 OpenBitFun 派活并等待结果，避免改用 shell 启动其他客户端。斜杠命令保持原文。外部 Agent 自行选择工具，只有实际出现 `AgentSpawn` 和 `AgentWait` 并领取结果，才算验证了委派。双方可以在不同会话中互换角色，同一调用链不允许回派祖先。

**运行中的会话**。在 ACP 主会话里输入追问时，停止按钮仍然可用。点「实时引导」或在输入框提交纯文本，会向当前主 Agent 请求 Steer。停止沿用 `session/cancel`，不会冻结进程或提供原地恢复。Steer 不向正在执行的子 Agent 插话。

- [协议实现](../../src/crates/interfaces/acp/src/client/manager/steering.rs) 只在初始化响应声明 `_meta.steering.supported` 时向当前运行中的会话发送 `_session/steering`。通过 `idleBehavior: promptRequired` 避免迟到的追问在提供方另开轮次。仅在收到 `injected` 后发布引导事件，重复提交同一消息 ID 不会重复注入。
- 暂不支持 ACP 排队、附件、切换主 Agent 或斜杠命令的实时引导。拒绝时保留输入草稿。原生 Agent 的排队设置不变。

## 委派入口和权限

- **直接选用 ACP 主 Agent**。本机绝对工作区路径、宿主已接纳的轮次和 ACP 的 HTTP MCP 能力是派活条件。[客户端桥接](../../src/crates/interfaces/acp/src/client/manager/delegation.rs) 在本机回环地址提供三个工具。会话凭据通过 HTTP 头传递。只有当前轮次可以使用它生成的 `turn_ref`，轮次结束时取消未完成的子任务。
- **内置主 Agent 选用 ACP**。仍用已注册的 `acp__<client>__prompt`。当该客户端有可委派目标时，普通本地顶层工具调用使用独立的子会话，等待文本返回。子级可以继续派活一次。[协调器](../../src/crates/assembly/core/src/agentic/coordination/coordinator/external_delegation.rs) 复用已有子任务执行、并发许可和结果存储。根为第 0 层，最多两层子任务。嵌套执行拿不到并发名额会直接失败。
- **授权**。目标须启用并允许作为子 Agent。只读调用者不能派活，自动批准的目标不可选。`reject_once` 调用方只可使用同为 `reject_once` 的目标。授权针对 ACP 协议请求，外部进程仍须由用户信任。子会话隔离对话，共享工作区。
- **范围**。MCP 目录只列出 ACP 目标。内置 `AgentSpawn` 的统一目录、ACP 调内置、断线重领和远程工作区传输尚未接入。未引入对子任务的中途插话、同级消息或额外调度器。

## 子任务生命周期

1. 宿主在打开、加载或恢复本地 ACP 会话时检查 HTTP MCP 能力。符合条件的会话共享一个仅监听本机回环地址的服务，每个绑定使用独立的请求头凭据。会话绑定释放时撤销凭据。
2. 宿主接纳轮次后绑定父会话、轮次和工作区。MCP 回调无需获取父会话执行 prompt 时持有的锁。`ListAvailableAgents` 返回当前可用的 `acp:<client_id>` 以及这一轮的 `turn_ref`。
3. `AgentSpawn` 只接受 `turn_ref`、`agent_id`、`agent_type`、`prompt`。宿主在派发和实际启动时检查权限和祖先链。协调器创建独立的后台任务，返回 `bg_task_id`。调用方不能指定父会话、工作区或已有的子会话。
4. `AgentWait` 校验轮次引用和整组任务 ID 的归属后，才从协调器领取结果。单次等待默认 30 秒，范围为 1 到 60 秒。等待超时可以使用相同任务 ID 再次查询。父轮次结束时撤销委派权限并取消未完成的任务。
5. [NSH 子任务卡片](../../src/nsh-ui/src/ui/SubagentCard.tsx) 从子任务类型、已关联会话或历史记录识别 ACP 身份。Codex、Claude Code、OpenCode 和 Antigravity 使用品牌图标。其他 ACP 客户端使用终端图标和所属设备提供的名称，目录中缺失时显示客户端 ID。内置 Agent 保留原有角色形象。

## 运行边界

委派服务由执行节点持有，外部进程必须能访问该节点的本地 MCP 服务。SSH 和容器工作区不启用这条委派路径。远程控制与 Fleet 仍通过会话所属节点的现有命令与事件访问会话。此功能没有新增跨设备委派协议，也不提供 Detached Dispatch 的断线后结果重领保证。

## 验证

[真实提供方测试](../../src/crates/interfaces/acp/src/client/manager/delegation/tests.rs) 使用空临时工作区，启动用户指定的 ACP 进程。它会使用已配置的模型并产生调用费用，默认跳过。测试要求最下层工作者生成一个上层事先不知道的单词，逐层核对领取的任务 ID、完成状态和最终回答。

```bash
OBF_TEST_ACP_PARENT=claude-code \
OBF_TEST_ACP_CHILD=codex \
cargo test --locked -p openbitfun-acp --no-default-features \
  --features client,openbitfun-core/git --lib live_acp_delegation -- --ignored --nocapture
```

测试接受内置预设 ID 或适配器的绝对路径，不配置派活名单。交换两个预设可验证反向委派。再设置 `OBF_TEST_ACP_LEAF` 为第三个客户端可验证两层子任务。单独设置 `OBF_TEST_ACP_NATIVE_TOOL=1` 可从内置工具的执行上下文开始，省去顶层模型调用。每个需要派活的 ACP 客户端都须支持 HTTP MCP。

通过 `OBF_TEST_ACP_NATURAL` 可指定自然语言委派请求。加上 `OBF_TEST_ACP_STEER=1` 时，测试会在派发期间向主 Agent 发送一次实时引导，并在同一轮最终回复里检查校验码。
