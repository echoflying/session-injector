# session-injector

基于 pi 扩展机制的跨 session 任务调度器。

## 功能

- 任务看板：Markdown 格式的 kanban 板（`~/.pi/agent/session-injector/task-board.md`）
- 4 个 AI 工具：`task_schedule` / `task_progress` / `task_done` / `task_fail`
- 2 个命令：`/tasks`（调度器管理）、`/tasks send`（发送任务）
- 调度架构：Dispatcher（A session 定时分派）+ Worker（B session 定时接手）

## 快速开始

```bash
# 创建任务（立即派发 + IPC 秒级通知，一步到位）
/tasks send <session> "下载字幕"

# 收发轮询开关（兜底；正常靠 IPC 秒级推送，不用轮询）
/tasks loop on       # 开启轮询（分派 10min + 信号 3s + 接手 5min）
/tasks loop off      # 关闭轮询
/tasks loop          # 查状态

```

## 架构

```
A（/tasks send 创建+立即派发，IPC 推送）  B（session_start 自动监听 IPC → 接手）
    │  addTask + dispatcherTick                 │  workerPick + 注入消息
    │  CAS queued→dispatched + sendIpcNotify     │  CAS dispatched→running
    └──────────────┬───────────────────────────┘
                   ▼  共享文件
   ~/.pi/agent/session-injector/task-board.md
```

- 跨 session 通信：**纯文件系统 + 定时器**（无跨进程事件依赖）
- 并发控制：`BoardStore.mutate()` 内的 CAS 快照比较
- Worker 接手：`workerPick()` CAS 到 running 后，用 `ctx.sendUserMessage()` 注入任务详情，强制开启新 turn 唤醒 LLM

## 文件结构

```
~/tasks/
├── index.ts      ← 薄入口（pi 从扩展目录根加载；仅 re-export src/index.js）
├── src/          ← 全部实际源码
└── docs/         ← 研究文档
```

| 文件（src/ 下） | 职责 |
|------|------|
| `index.ts` | 入口：工具注册、命令注册、调度/分派逻辑、看板 overlay |
| `board-store.ts` | `BoardStore`：磁盘读写 + mutate CAS |
| `board-helpers.ts` | `readTaskMeta`/`setTaskMeta`/`completeCard`/`failCard` |
| `markdown-parser.ts` | Markdown kanban 解析/序列化 |
| `project-board.ts` | 全局看板路径 `~/.pi/agent/session-injector/task-board.md` |
| `cards-in.ts` | `cardsIn(column)` 列内卡片枚举 |
| `types.ts` | `TaskStatus`/`TaskMeta`/`KanbanDocument` 类型 |

## 研究文档索引

> 本项目所有机制（跨 session 通信、session 注入、进程隔离、UI、状态同步等）的完整研究报告独立存放在：

- **[会话间机制研究报告](docs/SESSION_INJECTION.md)（主文档，含模式 A/B）**
- **[send_to_session 工具指南](docs/SEND_TO_SESSION_GUIDE.md)**
- **[IPC 实验结论](docs/EXPERIMENT_CONCLUSIONS.md)**

主文档覆盖：
- 跨 Session 通信三种方案（文件轮询 / JSONL+context 提醒 / 单进程引擎）
- Session 注入四种方式（timer+sendUserMessage / context 提醒 / sendMessage / appendEntry）
- 进程内事件机制的局限（EventBus / EventEmitter 不可跨进程）
- UI / Widget 显示机制与限制
- 状态同步并发控制（CAS / baseRevision / 文件锁）
- 决策矩阵：什么场景用什么机制
- 参考仓库（tower-do、kb、pi-monitor-plugin、pi-kanban0）与实验记录

## 已知限制

- **IPC 秒级推送**：A add 后 sendIpcNotify 推送 B，B 自动接手（session_start 已监听 socket）
- **只能注入当前 session**：`sendUserMessage` 无法跨进程发送给其他 session
- **定时器有延迟**：DISPATCH_INTERVAL_MS（10min）/ WORKER_POLL_MS（5min）决定最长等待
- **轮询只是兜底**：`/tasks loop on` 开启（分派 10min + 信号 3s + 接手 5min），正常靠 IPC 不用轮询
