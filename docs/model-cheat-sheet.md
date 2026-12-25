# 子代理模型速查（给 AI）

先区分**查看任务**、**给已派任务换模**和**修改新任务默认值**。三者不是同一个操作。

| 意图 | AI 调用 | 人工操作 |
| --- | --- | --- |
| 查看普通 SDK 任务的当前模型、待切换模型和额度等待状态 | `subagent_model({})` | `/taskmodel` |
| 给指定任务换模 | `subagent_changeModel({ target: "2 5", model: "provider/model-id" })` | `/taskmodel 2 5 provider/model-id` |
| 批量换模 | 同上，`target` 用 `"all"` 或精确的旧 `"provider/model-id"` | `/taskmodel all provider/model-id`，或用旧模型替换 `all` |
| 修改新派任务的角色默认值 | 编辑对应 `subagents.json` 的 `models[角色]` 或 `thinkingLevels[角色]` | `/subagents`（当前目录）或 `/subagents global`（全局） |

- 换模在**下一次模型请求**生效，不改默认值，不适用于讨论席位。优先按任务编号；换供应商前确认其有权接收任务上下文。目标模型必须使用已配置凭据的精确 `provider/model-id`。
- 当前目录配置是 `<cwd>/.pi/subagents.json`；全局是 `~/.pi/agent/subagents.json`，可用 `$PI_CODING_AGENT_DIR` 改目录。清除覆盖时删除该角色的字段，不写空字符串；保留其他角色和配置项。取值顺序：当前目录 → 全局 → 角色定义 → 主会话。
- 开关子代理：`/subagents on|off` 默认写当前目录的 `enabled`，`/subagents global on|off` 写全局；默认开启，当前目录覆盖全局。

## 源码调用速查

| 函数 | 何时用 |
| --- | --- |
| `selectModel(ctx, role, current?)` | `/subagents` 内部 TUI 函数，不是 AI 工具。`current` 传本级覆盖；返回完整的 `provider/model-id`、`""`（清除）或 `undefined`（取消）。 |
| `modelConfigPath(cwd?)` / `readRoleSettings(file?)` | 定位或读取配置；省略参数时分别使用全局路径或读取全局配置。 |
| `mergeSettings(global, local)` | 合并有效覆盖，当前目录优先；不写文件。 |
| `updateRoleSettings(file, expected, draft)` | 保存草稿；`expected` 是编辑前快照。返回是否写入，有并发冲突则抛错。 |

详见 [`selectModel` 交互与保存流程](select-model.md)。
