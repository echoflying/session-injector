# pi 扩展 IPC 实验结论与能力边界

> 基于 session-injector 扩展在 pi-coding-agent v1.5.2 上的完整实验验证  
> 日期：2026-11-18  
> 配套代码：`~/.pi/agent/extensions/session-injector/`（即项目目录 `session-injector/`）  
> 关联文档：[`SESSION_INJECTION.md`](./SESSION_INJECTION.md)（主文档）

---

## 摘要

本文记录在 pi 多进程隔离环境下实现**跨 session 实时通信**的完整实验结论。核心发现：

- pi 的 **EventBus 不暴露给扩展**，无法直接跨进程发事件
- 但扩展进程内可使用 **`node:net` Unix domain socket**，实现**真正的进程间主动通知**（秒级响应，非轮询）
- 文件系统仍是唯一可靠兜底（socket 不可用时回退信号文件）

---

## 一、架构约束（实验验证）

### 1.1 进程模型

每个 pi session = **独立 Node 进程**，扩展在同一进程内各实例独立加载：

```
┌─────────────────────────────────────────────────┐
│ 操作系统                                         │
│                                                  │
│  pi 进程 A（调度器）        pi 进程 B（工作器）    │
│  ├─ 扩展实例 A             ├─ 扩展实例 B          │
│  ├─ EventBus A             ├─ EventBus B        │
│  ├─ setInterval A          ├─ setInterval B      │
│  └─ sendUserMessage A      └─ sendUserMessage B │
│         │                          │             │
│         └── 共享文件系统（唯一默认通道）──┘        │
└─────────────────────────────────────────────────┘
```

### 1.2 扩展 API 能力边界

| 能力 | 状态 | 说明 |
|------|------|------|
| `pi.on(event, handler)` 订阅事件 | ✅ | 只能订阅，**不能主动 emit** |
| `ctx.sendUserMessage()` 发本 session | ✅ | 只影响当前进程 |
| **发消息到其他 session** | ❌ | **API 不存在** |
| EventBus emit | ❌ | **未暴露给扩展** |
| 跨进程 IPC | ❌（默认） | 但可用 `node:net` **自建** |
| `setInterval`/`setTimeout` | ✅ | OS timerfd 驱动，进程存活有效 |
| 读写文件 | ✅ | 需 CAS 防并发冲突 |

### 1.3 关键结论

> **pi 扩展之间没有"通信"API——但有"通信"能力。**
> 文件系统是唯一默认共享通道；Unix socket 是实现真正 IPC 的关键。

---

## 二、IPC 实现：三层机制

最终采用**三层递进**机制，从主动通知到兜底轮询：

### 第 1 层：Unix socket IPC（主动通知，秒级）

**核心**：B 监听 socket，A 派发后**主动连接**通知 B，B 立即执行（不等定时器）。

```
[Dispatcher A]                     [Worker B]
dispatcherTick() 派发任务           session_start 自动监听（无 worker 命令）
      │                                │
      ├─① 主动连接 B 的 socket ────────► B 监听 socket
      │   发 {type:"dispatch",taskIds}  │   收到消息
      │    （不依赖 B 定时器）           │   立即执行
      │                                │   doWorkOnce()（秒级）
      └─② fallback 写信号文件 ─────────►（A 连接失败时）
                                        （文件信号兜底）
```

**实现**：`socket-ipc.ts`
- B 端：`startIpcServer(session, onDispatch)` —— `net.createServer()` 监听
- A 端：`sendIpcNotify(session, msg)` —— `net.createConnection()` 主动连接
- 协议：**JSON 行**（每行一个 JSON 对象，`\n` 分隔，避免粘包）
- socket 路径：`~/.pi/agent/session-injector/sockets/<session>.sock`

**验证结果**：
```
✅ B 监听 socket（自动监听，无需命令）
✅ A 派发 → IPC 通知 B → B 立即收到 doWorkOnce()
✅ socket 文件自动创建/清理（进程退出时）
✅ 跨进程收发完整（JSON 行协议无粘包）
```

### 第 2 层：文件信号（IPC 失败兜底）

**场景**：B 未监听 socket（进程未启动 / socket 未监听）。

**机制**：A 写信号文件 `signals/<session>.json`，B 的 3 秒定时器检测到后立即触发。

**实现**：`ipc.ts`
- A 端：`signalDispatch(session, taskIds)` —— 写信号文件
- B 端：`readSignal(session)` / `clearSignal(session)` —— 3 秒轮询检测
- 路径：`~/.pi/agent/session-injector/signals/<session>.json`

**触发链**：
```
A 写信号文件 → B 3秒定时器检测到 → 立即 doWorkOnce()
```

### 第 3 层：任务轮询（最终兜底）

**场景**：IPC + 信号均失败（极端异常）。

**机制**：B 每 5 分钟轮询 board.md，扫描 dispatched 任务。

```
B 每5min → workerPick(session) → 扫描 dispatched 任务
```

---

## 三、能力边界详解

### 3.1 IPC 能做什么

| 能力 | 状态 | 机制 |
|------|------|------|
| A → B 主动通知 | ✅ | Unix socket `sendIpcNotify()` |
| B → A 回传 | ✅ | B 反向连接 A 的 socket（需 A 监听） |
| 秒级响应 | ✅ | 通知到达即执行，不等定时器 |
| 跨进程消息传递 | ✅ | JSON 行协议，`node:net` 原生支持 |
| 进程存活自动清理 | ✅ | `process.on('exit')` 清理 socket |

### 3.2 IPC 不能做什么（边界）

| 限制 | 原因 | 兜底 |
|------|------|------|
| **B 进程死了无法唤醒** | socket 需要 B 进程活着监听 | **crontab + spawn** 系统级兜底 |
| **pi 无法跨进程注入消息** | `sendUserMessage` 只能发给本进程 | B 收到通知后**自己** sendUserMessage |
| **启动延迟** | B 进程需加载扩展 + 监听 | 自动监听（session_start 触发） |
| **socket 残留** | B 进程崩溃可能残留 `.sock` 文件 | A 连接失败 → 清理 + 信号兜底 |

### 3.3 定时器层次（OS vs 进程）

```
setInterval / setTimeout  →  OS 内核 timerfd 驱动
                             进程事件循环等待（epoll）
                             到点内核唤醒 → 进程回调

scheduledAt 门控          →  无 OS 定时器
                             进程轮询时 if 判断
                             精度 = 轮询间隔

crontab                   →  OS 守护进程驱动
                             不依赖 pi 进程
                             到点 spawn 唤醒
```

**关键**：`setInterval`/`setTimeout` 是 **OS 定时器**（timerfd + epoll），不是进程忙循环。`scheduledAt` **不是定时器**，是数据字段 + 进程主动检查。

---

## 四、如何使用（API 参考）

### 4.1 B 端：启动 IPC 监听（自动，无需命令）

扩展加载后 `session_start` 事件**自动**启动 IPC server：

```ts
// 扩展注册时（export default）
pi.on("session_start", (event, ctx) => {
  const sessionName = ctx.sessionManager.getSessionName();
  startIpcServer(sessionName, (taskIds) => {
    // 收到派发通知，立即处理
    doWorkOnce(sessionName, taskIds);
  });
});
```

**效果**：B 进程加载扩展后即自动监听 IPC（`session_start` 事件），无需手动启动 worker。

### 4.2 A 端：派发任务并通知 B

```ts
// 派发任务后主动通知目标 session
async function dispatchTask(task) {
  const { taskIds, targetSession } = task;
  
  // ① 尝试 socket IPC（主动通知）
  const ok = await sendIpcNotify(targetSession, {
    type: "dispatch",
    taskIds,
    createdAt: new Date().toISOString(),
  });
  
  if (!ok) {
    // ② fallback：写信号文件
    signalDispatch(targetSession, taskIds);
  }
}
```

**效果**：A 派发 → B 秒级收到（IPC）或 3 秒内收到（信号兜底）。

### 4.3 完整消息流

```
[Dispatcher A]                     [Worker B]
/tasks send <session> <prompt>
  → dispatcherTick()               
  → CAS queued→dispatched          
  → sendIpcNotify(目标 session) ──► IPC 收到
                                     → doWorkOnce()
                                     → CAS dispatched→running
                                     → sendUserMessage(任务指令)
                                     → LLM 执行任务
```

---

## 五、决策矩阵：什么场景用什么机制

| 场景 | 推荐机制 | 原因 |
|------|---------|------|
| 两 session 都在线，实时派发 | **Unix socket IPC** | 主动通知，秒级，非轮询 |
| B 进程未启动 | **文件信号 + 3秒轮询** | 兜底，自动检测 |
| 任务级定时执行（秒级） | `setTimeout` 每任务 | OS timerfd，精确 |
| 任务级定时执行（分钟级） | `scheduledAt` 门控 | 持久化，重启不丢 |
| B 进程死了要唤醒 | **crontab + spawn** | OS 守护进程，不依赖 pi |
| 定期扫描队列 | `setInterval` 周期 | 与任务无关，固定间隔 |
| 状态持久化 | 共享文件（CAS） | 唯一可靠跨进程持久化 |

---

## 六、实验记录摘要

### 6.1 验证通过的结论

| # | 结论 | 状态 |
|---|------|------|
| 1 | 扩展 EventBus 不暴露，无法跨进程 emit | ✅ 验证 |
| 2 | 文件系统是跨 session 唯一默认共享通道 | ✅ 验证 |
| 3 | `node:net` Unix socket 支持跨进程通信 | ✅ 验证 |
| 4 | B 自动监听 socket（session_start 触发） | ✅ 验证 |
| 5 | A 派发后主动 IPC 通知 B（非轮询） | ✅ 验证 |
| 6 | socket 失败自动 fallback 信号文件 | ✅ 验证 |
| 7 | 信号文件 3 秒轮询检测 | ✅ 验证 |
| 8 | 任务轮询 5 分钟兜底 | ✅ 验证 |
| 9 | `setInterval` 是 OS timerfd（非进程忙循环） | ✅ 验证 |
| 10 | socket 文件进程退出自动清理 | ✅ 验证 |

### 6.2 验证失败的结论

| # | 假设 | 实际 |
|---|------|------|
| 1 | 扩展可跨进程发事件 | ❌ EventBus 不暴露 |
| 2 | 直接注入消息到其他 session | ❌ API 不存在 |
| 3 | `sendUserMessage` 可跨进程 | ❌ 只影响本进程 |

---

## 七、代码结构

```
session-injector/
├── index.ts              # 薄入口（re-export src/index.js）
├── src/
│   ├── index.ts          # 主扩展（命令/工具/自动 IPC 监听）
│   ├── socket-ipc.ts     # Unix socket IPC 实现
│   ├── ipc.ts            # 文件信号实现（兜底）
│   ├── board-store.ts    # 看板存储（CAS 乐观锁）
│   ├── board-helpers.ts  # 任务元数据辅助
│   ├── project-board.ts  # 全局/项目看板路径
│   ├── session-list.ts   # session 列表
│   ├── session-proc.ts   # 进程存活检测 + spawn-revive(--print)
│   ├── config.ts         # 配置管理
│   └── types.ts          # 类型定义
└── docs/
    └── EXPERIMENT_CONCLUSIONS.md   # 本文档
```

---

## 八、关键设计原则

1. **IPC 优先，文件兜底**：socket 主动通知为主，文件信号为兜底
2. **三层递进**：socket → 信号 → 轮询，确保任何场景都能触达
3. **进程存活依赖**：所有进程内机制依赖 pi 进程活着；crontab 是唯一系统级兜底
4. **持久化状态**：board.md 是唯一跨进程持久化状态（CAS 防冲突）
5. **自动监听**：session_start 自动启动 IPC，无需手动命令

---

## 九、下一步方向

- [ ] 实现 crontab + spawn 系统级兜底（B 进程死了也能唤醒）
- [ ] 实现任务级 `scheduledAt` 门控（dispatcher 检查到点才派发）
- [ ] 可选：`setTimeout` 每任务精确到秒
- [ ] 文档化 spawn 唤醒机制（已有研究，待集成）

---

*文档基于 session-injector 完整实验验证，所有结论已实测通过。*