# Session 注入机制（统一研究报告）

> **核心概念**：如何向一个 **session** 注入消息/指令，让其中的 pi agent 感知并处理。
> 统一了此前两个文档：`MPI_MECANISM_RESEARCH.md`（session 间机制）+ `PHONE_RPC_BRIDGE.md`（外部远程对话）。
> 基于 pi-coding-agent v1.5.2 源码 + tower-do/kb 逆向分析 + 本项目实践。
> 整理日期：2026-11-22

---

## 目录

- [〇、两种模式总览](#〇两种模式总览)
- [一、核心概念：Session 注入是什么](#一核心概念session-注入是什么)
- [二、模式 A：注入式（Injection，Session 内部注入）](#二模式-a注入式injection-session-内部注入)
- [三、模式 B：拉起式（Spawn/Revive，外部拉起）](#三模式-b拉起式spawnrevive外部拉起)
- [四、两种模式对比与决策](#四两种模式对比与决策)
- [五、实现文件与代码结构](#五实现文件与代码结构)
- [六、附录：详细实验记录（归档引用）](#六附录详细实验记录归档引用)

---

## 〇、两种模式总览

**Session 注入**分两种模式，本质都是"让某个 session 的 pi agent 开始一轮 LLM 处理"，区别在于**注入者**与**通信路径**：

| | **模式 A：注入式（Injection）** | **模式 B：拉起式（Spawn/Revive）** |
|---|---|---|
| **注入者** | 另一个 session（A 注入到 B） | 外部客户端（手机/浏览器） |
| **触发者** | A session 的扩展 | 手机用户 |
| **通信路径** | 扩展 ↔ 扩展（socket IPC / 信号 / 轮询 / spawn） | 外部 → 桥接 → pi RPC（stdin/stdout） |
| **与 pi 交互** | **扩展 API**（`pi.on` / `pi.sendUserMessage`） | **pi 原生 RPC**（`prompt` 命令） |
| **是否需要扩展** | ✅ **需要**（session-injector） | ❌ **不需要**（纯 pi 原生） |
| **最终注入动作** | B 进程内 `sendUserMessage` | pi 原生 `prompt` |
| **文档章节** | §二 | §三 |

```
模式 A（注入式，内部）：
[A session 扩展] ──socket/IPC/信号──► [B session 扩展] ──sendUserMessage──► B 的 LLM

模式 B（拉起式，外部）：
[手机] ──HTTP/SSE──► [桥接] ──stdin/stdout──► [pi RPC 原生] ──prompt──► LLM
```

**一句话**：模式 A（注入式）是"pi 不原生支持跨 session 注入，所以自己造 IPC 唤醒 B，让 B 自己注入"（核心：**注入已有进程**，不 spawn，常驻）；模式 B（拉起式）是"pi 原生 RPC 协议，桥接只是客户端"（核心：**spawn 独立进程**，临时，只适合目标无活跃进程）。

---

## 一、核心概念：Session 注入是什么

### 1.1 定义

**Session 注入** = 向一个 pi session 注入消息（通常触发一轮 LLM 处理）。

pi 提供**原生注入动作**，但**只在调用它的进程内生效**：

```ts
// ① 注入用户消息（触发 LLM turn）—— 最常用
pi.sendUserMessage(content, { deliverAs?: "steer" | "followUp" });

// ② 注入自定义消息（不触发 turn，仅显示或给 LLM 看）
ctx.sendMessage({ customType, content, display }, { triggerTurn });
```

内部链路（`agent-session.js:2012`）：
```
sendUserMessage → prompt() → _preparePrompt()
  ├─ B 空闲 → _startRun() → 立即开新 turn ✅
  └─ B 流式中 → steer/followUp 排队 ⏳
```

### 1.2 关键约束（源码验证）

| 能力 | 是否可用 | 说明 |
|---|---|---|
| 发送消息到**本** session | ✅ | `sendUserMessage` / `sendMessage` |
| 发送消息到**其他** session | ❌ | **API 不存在** |
| 跨进程 IPC / 信号 | ❌ | 无此类 API |
| EventBus emit | ❌ | 只能订阅，不能主动 emit |
| `switchSession()` | ⚠️ | **exec-like**（当前进程换成目标 session 执行），**不是 IPC**，不能异步唤醒远端 |

**结论**：pi 原生只能"进程内注入"。跨 session 注入必须**自己造通信层**（模式 A）；外部注入则走 pi 原生 RPC（模式 B）。

### 1.3 为什么有两种模式

- **模式 A（注入式）**：两个 pi 进程**内存隔离**，pi 无跨进程注入 API → 必须自建 IPC 让 B 醒来，B 自己注入。核心机制：**注入已有进程**（socket IPC，不 spawn，常驻），适用于目标 session **已有进程/常驻任务**。
- **模式 B（拉起式）**：外部客户端（手机）**不是 pi 进程**，无法用扩展 API → 走 pi 的 RPC 协议（`pi --mode rpc` 的 stdin/stdout），桥接做翻译。核心机制：**spawn 独立进程**（临时对话），只适用于目标 session **没有活跃进程**（否则双进程双写混乱）。

---

## 二、模式 A：注入式（Injection）—— Session 内部注入

### 2.1 架构：Dispatcher + Worker

```
[A session = Dispatcher]              [B session = Worker]
  ┌──────────────────┐                  ┌──────────────────┐
  │ session-injector    │                  │ session-injector    │
  │ 扩展实例 A        │                  │ 扩展实例 B        │
  │                  │                  │                  │
  │ 定时扫描 Todo     │                  │ 定时扫描 Dispatched│
  │ CAS queued→dispatched               │ CAS dispatched→running
  └───────┬──────────┘                  └───────┬──────────┘
          │                                     │
          └──── 共享文件 ~/.pi/agent/session-injector/task-board.md ──┘
```

- 两个 session = 两个**完全独立** Node 进程（`main.js:755` 每进程一个 runtime，内存隔离）
- 共享的只有**文件系统**（board 文件）
- 每任务带 `@{assignedSession=B}` 元数据标识归属

### 2.2 三层唤醒机制（B 怎么被叫醒）

pi 无法跨进程推送，所以用"**叫醒 B，让 B 自己动手**"。三层递进：

```
① 主路径：Socket IPC（A 主动连 B 的 Unix socket）→ 秒级 ⚡
     A 派发后 connect B 的 socket → B 回调 doWorkOnce()

② 兜底：文件信号 + 3 秒检测
     A 的 socket 失败 → A 写 signal 文件 → B 每 3s readSignal()

③ 兜底：5 分钟轮询扫 board
     万一 socket+信号都漏 → B 每 5min 扫 task-board.md

【额外】spawn-revive：B 进程死了（session 文件在 + 无进程）→ A 用 screen 拉起交互式 pi（常驻监听 IPC，接管任务；--print 是单次处理，不够常驻）
```

| 层 | 机制 | 延迟 | 触发 |
|---|---|---|---|
| 主 | Socket IPC（`node:net`） | 秒级 | A 主动 connect |
| 兜底① | 信号文件（`node:fs`）+ 3s 检测 | 秒级 | B 定时器 |
| 兜底② | 5 分钟轮询 | ≤5min | B 定时器 |
| 复活 | `screen` 拉起交互式 pi（常驻） | 秒级 | A 用 socket//proc/net/unix 检测 B 死了 |

**注意**：3 秒和 5 分钟都是**模式 A**（worker 端兜底）。模式 B（手机对话）**没有定时器**，纯事件驱动。

**存活检测判据（重要）**：判断 B 进程是否在，**不能用 `PI_SESSION_FILE` 环境变量**（只有 `pi --mode rpc` 进程会设，交互式 pi 不设；`cmdline` 只显示 "pi"，进程不持有 JSONL fd，fuser/lsof 不可用）。可靠判据：**socket 可连**（`connect` 成功 = 进程在监听）或 **`/proc/net/unix` 找 socket inode → 遍历 `/proc/<pid>/fd` 定位 PID**（`session-proc.ts:findSessionPid`）。

### 2.3 B 怎么知道去读文件（约定机制）

B **不是被"指引"**，而是**代码里写死**了路径和筛选规则：

```
B 的扩展启动时注册：
  ├─ socket 监听（session_start 自动启动）
  ├─ 3 秒信号检测定时器
  └─ 5 分钟轮询定时器

任何触发 → doWorkOnce(sessionName)
  ├─ openStore() → 读 ~/.pi/agent/session-injector/task-board.md  ← 路径写死
  ├─ workerPick(sessionName)
  │    └─ 过滤：status=="dispatched" && assignedSession==自己  ← 约定
  └─ 对每个选中任务 → pi.sendUserMessage(纯任务指令)
```

**类比**：board 文件 = 共享内存结构体数组；`workerPick` = 遍历 + `if (card.assignedSession == myId)`；通知（socket/信号）只是**唤醒** B 去遍历。

### 2.4 完整链路（A 派发 → B 处理）

```
A：/tasks send <session> "任务"
  → addTask() 写 board：卡片 status=queued
A：dispatcherTick() 定时扫描
  → CAS queued→dispatched（写 assignedSession）
  → sendIpcNotify(B) 连 B 的 socket
      ├─ 成功 → B 立即 doWorkOnce()
      └─ 失败 → 写 signal 文件（B 3s 检测）
B：doWorkOnce()
  → workerPick()：CAS dispatched→running
  → pi.sendUserMessage(formatTaskInstruction(task))  ← 纯指令，无管理痕迹
B：LLM 处理 → 完成后回写 board（done）

【B 死了时】A：spawn-revive（screen 拉起交互式 pi，常驻监听 IPC 接管任务）
```

### 2.5 注入内容格式

- **纯任务指令**：`formatTaskInstruction()` 剥离 `[TASK_DISPATCHED]`/`ID:`/`Title:`/`---`/`@{...}` 等管理产物
- B 看到的是**用户直接输入般**的纯指令（如"下载 xxx 到 /yyy"）

---

## 三、模式 B：拉起式（Spawn/Revive）—— 外部拉起

> ⚠️ **演进说明**：原独立的 8765 `pi-rpc-bridge.js`（`--mode rpc`）已**废弃移除**。手机/浏览器访问现由 **39000 dashboard** 承担，采用**模式 A 注入式**（socket IPC）+ `spawnPrintTvLife`（`pi --print --session`）兜底。下文 3.1~3.5 保留原 RPC 桥接的**设计原理**供参考，实际实现已并入 39000。

### 3.1 原理

```
[手机浏览器] ──HTTP/SSE──► 39000 dashboard ──(socket IPC / spawnPrint)──► pi 会话
                              (独立进程)                              │
                              ├─ HTTP 服务器                          ▼
                              ├─ SSE 推送                      LLM 回复
                              └─ socket 注入 / --print 兜底    text/thinking_delta
```

- **零编译零依赖**：只用 `node:http` / `node:child_process` / `node:fs`
- 39000 是独立进程（常驻），**不是扩展
- 手机对话由 **pi 原生 RPC 的 `prompt` 命令**处理，**不经过我们的扩展**
- **适用条件（关键）**：只适合目标 session **没有活跃进程**。若目标已有进程，Mode B 会 spawn 第二个进程 → **双进程双写同一 JSONL → 文件混乱**（O_APPEND 竞争 + 上下文不同步 + 状态冲突）。此时应改用**模式 A（注入式）**或 clean session。

### 3.2 SESSION 选择器（顶部下拉，类 /resume）

| 端点 | 说明 |
|---|---|
| `GET /sessions` | 扫描 `~/.pi/agent/sessions/`，返回 name/lastActivity/isCurrent |
| `POST /switch {sessionPath}` | 发 `switch_session` RPC（pi 原生，保留历史，类 `/resume`） |
| `POST /new` | 创建干净 session + `switch_session` 切换 |
| SSE `session_changed` | 切换成功广播（前端自动清空 + 刷新列表） |

- **选择已有 session**：下拉列出所有（`session_info.name` + 最近活动 + ●当前），选择即切换
- **新建**：一键创建全新干净 session 并自动切换

**实测**：切到目标会话 → 发消息 → `session_changed → prompt_accepted → thinking×132 → text_delta×14 → settled` ✅

### 3.3 关键发现

1. **手机对话必须用干净 session**（最重要）
   - 有工具历史的 session → 模型**陷入诊断/工具循环**，text 为空（持续 thinking+toolcall）
   - 干净 session（无工具历史）→ 模型直接 text 回复（实测 10.5s，`tools=0`）
   - 默认每次桥接启动自动创建干净 session（`phone-<时间戳>.jsonl`）

2. **模型配额/限流（上游 flex 服务，非桥接问题）**
   - `sensenova-flash-plus` 每日配额耗尽（`quota_daily`/`no_eligible_channel`）
   - `mix-deepseek-v4-flash` 正常 → 桥接默认用此模型
   - flex 路由器可能 429 `rpm_limit`（通道限流）

3. **必须用 `--session`（不能 `--no-session`）**
   - `--no-session` 下模型不产出（prompt 受理但零事件）

4. **`streamingBehavior:"steer"` 是空回复原因**
   - agent 空闲时用 steer → 空回复；桥接改为默认普通 prompt，忙时才 steer

5. **前端 JS 陷阱**
   - `thinking && ...textContent += delta` → `Invalid left-hand side`（整个 script 不执行，"连接中"）
   - 必须 `if (thinking) thinking.querySelector('.t').textContent += delta`

6. **按钮恢复时机**：`text_end`（一条回复完成）即恢复，不必等 `settled`

7. **reasoning 模型**：先 `thinking_delta` 后 `text_delta`；响应时间随 session 历史增大而变慢
8. **双进程混乱风险（重要）**：`switch_session` 到已有进程的 session → bridge spawn 第二个 `pi --mode rpc` 进程 → **两个进程写同一 JSONL**。必须用 clean session 或确认目标无进程。

### 3.4 协议

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 聊天 HTML 页面 |
| GET | `/stream` | SSE 事件流（`prompt_accepted`/`thinking_*`/`text_*`/`toolcall_start`/`settled`/`session_changed`） |
| POST | `/send` | `{"message":"..."}` → 发 `prompt` RPC 命令 |
| GET | `/sessions` | 列出所有 session |
| POST | `/switch` | `{"sessionPath":"..."}` → `switch_session` RPC |
| POST | `/new` | 创建干净 session + 切换 |

### 3.5 启动与访问（已演进）

> ⚠️ 独立的 8765 `pi-rpc-bridge.js` 已**废弃移除**。手机/浏览器访问已并入 **39000 dashboard**（`dashboard/server.js`），改为 **模式 A 注入式**（`injectTaskToBoard` + socket IPC + SSE 回复捕获），消除了 8765 的双进程风险。

- 访问：`http://<路由器IP>:39000`
- 桥接原理（HTTP/SSE + spawn）仍有效，但由 39000 实现，不再独立端口
- 若目标 session 无活跃进程，39000 走 `spawnPrintTvLife`（`pi --print --session`）兜底

---

## 四、两种模式对比与决策

### 4.1 对比表

| 维度 | 模式 A（注入式，内部） | 模式 B（拉起式，外部） |
|---|---|---|
| 触发者 | 另一 session（A） | 外部用户（手机） |
| 通信 | 扩展↔扩展（socket/信号/轮询/spawn） | 桥接→pi RPC（stdin/stdout） |
| 需要扩展 | ✅ | ❌ |
| 与 pi 交互 | 扩展 API（`sendUserMessage`） | pi 原生 RPC（`prompt`） |
| 定时器 | 3s 信号 + 5min 轮询 | 无（事件驱动） |
| 延迟 | 秒级~5min（分层兜底） | 模型响应时间 |
| 典型用途 | 任务调度/跨会话协作 | 手机远程对话 |
| **适用条件** | 目标**有活跃进程**/常驻任务 | 目标**没有活跃进程**（否则双进程双写混乱） |
| **进程** | 复用已有（不 spawn） | spawn 独立进程（临时） |

### 4.2 决策逻辑

- **要跨 session 协作**（A 给 B 派任务）→ **模式 A（注入式）**（扩展 + IPC，注入已有进程，常驻）
- **要外部访问**（手机/浏览器对话）→ **模式 B（拉起式）**（RPC bridge，spawn 独立进程，临时）
- **适用条件（关键）**：模式 A 适合目标 session **有活跃进程/常驻任务**；模式 B 只适合目标 session **没有活跃进程**（否则 spawn 第二个进程 → 双进程双写混乱）
- **两者可共存**：模式 B 的 RPC 进程会自动加载扩展（模式 A 的扩展"陪跑"），但互不处理对方消息

### 4.3 与 pi-web 对比（模式 B）

| 项 | 本方案（RPC bridge） | pi-web |
|---|---|---|
| 安装 | 零（node 原生） | 需编译 node-pty（~100MB 工具链） |
| 依赖 | 零 npm | fastify/ws/lit 等 |
| 手机适配 | ✅ | ✅（更全） |
| 多 session | ✅ 切换/新建 | 多 session/fleet |
| agent 保活 | RPC 子进程（重连） | session daemon（断开不断） |
| 代价 | **极低** | 中高（编译） |

---

## 五、实现文件与代码结构

```
session-injector/                    ← 扩展目录 symlink: ~/.pi/agent/extensions/session-injector
├── index.ts                          # 薄入口：仅 re-export src/index.js（pi 加载此文件）
├── src/                              # 全部实际源码
│   ├── index.ts                      # 扩展入口：注册 /tasks 命令 + AI 工具 + session_start 事件
│   ├── board-store.ts                # BoardStore：读写 task-board.md，CAS + 原子写
│   ├── board-helpers.ts              # 卡片元数据读写（@{status=}/{assignedSession=}）
│   ├── project-board.ts              # board 路径解析
│   ├── cards-in.ts / markdown-parser.ts # 看板解析
│   ├── config.ts                     # 配置读写（workingSession 已移除）
│   ├── session-list.ts               # session 扫描/解析
│   ├── ipc.ts                        # 文件信号（模式 A 兜底①）
│   ├── socket-ipc.ts                 # Unix socket IPC（模式 A 主路径）
│   ├── session-proc.ts               # session 进程存活检测 + spawn-revive(--print)
│   └── types.ts                      # TaskStatus/TaskMeta/KanbanDocument 类型
├── docs/
│   ├── SEND_TO_SESSION_GUIDE.md      # send_to_session 工具使用指南
│   ├── SESSION_INJECTION.md          # 本文档
│   └── EXPERIMENT_CONCLUSIONS.md     # 实验结论
└── README.md
```

---

## 六、附录：关键结论速览

- **`docs/EXPERIMENT_CONCLUSIONS.md`** — IPC 实验结论（10 通过 / 3 失败）
- 关键结论速览：
  - pi 无跨 session 注入 API（唯一原生是进程内 `sendUserMessage`）
  - `switchSession()` 是 exec-like，非 IPC
  - 扩展只能订阅 EventBus，不能 emit 跨进程
  - spawn 复活（`pi --print --session`）验证可行 → 已落地为 spawn-revive（`--print` 一次性执行，无常驻交互式进程）
  - 存活检测判据：socket 可连 + /proc/net/unix 定位 PID（非 PI_SESSION_FILE）
  - Mode B 双进程双写混乱：目标有进程时 spawn 第二个进程 → 同一 JSONL 双写混乱
  - jiti 2.6.1 不支持空 `throw;`；模板字符串全角括号可致误导性 ParseError

---

*统一版 v2.2 | 合并 session 间机制 + 手机桥接，以"Session 注入"为主线，分模式 A（注入式 Injection，内部）/ 模式 B（拉起式 Spawn/Revive，外部）*

---

## spawn-revive：--print 模式（无常驻进程时的执行方式）

目标 session 没有常驻 pi 进程时，A 不再拉起常驻交互式 pi，而是用 `--print` 一次性执行：

```
pi --print --session <session>.jsonl @<prompt.txt>
```

- 读该 session 完整历史 → LLM 执行指令 → 对话追加写入**同一个** session 文件 → **进程退出**
- 用户后续 `/resume` 该 session 可接着之前的内容，不会双进程并存

**防重复拉起**（精确判据，不用冷却期）：
- spawn 时写 `printing-<name>.json`（含 pid）
- `--print` 进程退出的 `session_shutdown` → `clearPrinting()` 删掉
- `isPrinting()`：状态文件存在 **且** pid 还活着；pid 死了（崩溃）自动清理并允许重新拉起
- 为什么不查 cmdline：实测 pi 进程的 argv 只剩 `pi`（pi 自身改 argv），`--session` 参数查不到
- 为什么不用冷却期：任务跑超过冷却时长会重复 spawn；退出后还要傻等

**board 状态流转**：`queued → dispatched → running → done`
- spawn `--print` 成功后立即标 `running`（`markDispatchedRunning`）
- 每轮 `dispatcherTick` 开头 `settleFinishedRunning()`：目标 session 既无 `--print` 进程也无常驻进程 → 自动标 `done`

## socket 残留（重要教训）

扩展建的 IPC `net.Server` **必须由扩展自己 close**：
- pi 不知道扩展建了 socket，session 切换时不会帮你关
- `startIpcServer()` 开头先 `closeIpcServer()`（模块级 track 上一个，不依赖返回值）
- `session_shutdown` → `closeIpcServer()` + `clearPrinting()`
- 否则旧 session 的 socket 对象残留在内核里（`/proc/net/unix` 仍记着它的 path），`findSessionPid` 会把持有它的进程误判成那个旧 session 还活着
- `findSessionPid` 已改为按 inode 降序遍历（优先最近 bind 的那个），减少对历史残留的依赖
- 已产生的孤儿 socket 只能随进程退出由内核回收
