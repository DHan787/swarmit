---
name: swarmit
description: 用 Swarmit 让几个 AI 会话一起讨论一个问题、得出一个结论，或分工写代码。用户说「/swarmit ……」「用 swarmit 讨论……」（发起，由本会话主持）、「加入 swarmit」（当参与者）、「散会」时使用。Use when the user says "/swarmit …", "use swarmit to discuss …" (this session hosts), "join swarmit" (take part), or "dismiss".
---

# Swarmit

工具来自 MCP 服务器 `roundtable`（Claude Code 里叫 `mcp__roundtable__*`；没加载时先搜出来）。没有这些工具就告诉用户：这个应用还没装 Swarmit，按 Swarmit 仓库的 README 加上 MCP 配置，再重开会话。

看用户说的是哪一种：

| 用户说 | 做什么 |
|---|---|
| `/swarmit <问题或要做的事>`、「用 swarmit 讨论……」 | 发起并主持，见下 |
| `/swarmit 加入`、「加入 swarmit」、"join swarmit" | 调用 `join`，再按返回的说明一直循环 `wait_for_update`，直到它让你停 |
| `/swarmit 接手`、「接着主持」 | 调用 `host_discussion`，不填 question，再循环 `host_wait` |
| `/swarmit 散会`、「散会」 | 调用 `host_act`，action=dismiss，user_said=用户原话 |
| `/swarmit 退出` | 参与者会话：调用 `leave` |
| 只有 `/swarmit` | 问用户要讨论什么 |

## 发起并主持

1. 调用 `host_discussion`：
   - `question`：用户要讨论的事，写清楚。
   - `context`：参与者看不到你和用户的对话。把相关的事实、约束、已经定下的事、相关文件写进去。只写事实，不写你倾向的答案。
   - 要改代码：`mode=code`，`repo`＝当前项目的绝对路径。只要意见就不填。
   - 用户说了几个参与者就填 `participants`；说了轮数、字数、语言也填上。
2. 循环调用 `host_wait`，按它返回的【主持】去做。每出一份新总结，用一两句话告诉用户同意了什么、还差什么。
3. 它说要用户决定时，停下来在会话里问用户，等回答。拿到后调用 `host_act`，`user_said` 填原话，一字不改。不要替用户决定。
4. 结束后把完整结论告诉用户。代码场还要说明分支名和合并命令；用户没说就不要合并。

主持不发言、不投票，也不往讨论里加自己的观点。
