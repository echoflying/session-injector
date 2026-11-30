# send_to_session 工具使用指南

> 本指南教任何 session 如何用 `send_to_session` 工具发消息给另一个 session（跨会话通信）。
> 你（源会话）需要已加载本扩展，工具注册于 `src/index.ts`。

## 一、唯一正确的方法

调用工具：

```
send_to_session(session="<目标会话名>", message="你的消息内容")
```

## 二、参数说明

- **session**：目标会话名，**必须精确匹配目标会话的名字**
  - ❌ 错：大小写/空格不符、写成了其他会话
  - ✅ 对：用 `/tasks session` 查准确名字后照抄
- **message**：要发送的消息内容（**纯文本**）
  - ❌ 不要带 `@{...}` 语法、不要带 `- [ ]` 复选框、不要带 `#`
  - ✅ 直接写你要说的话（如 `你好，我报1`）

## 三、成功标志（怎么知道发对了）

调用后返回：

```
已发送给 @<目标会话名>（本次派发 N 个任务）
```

这说明：
1. 任务卡已创建（`assignedSession=<目标>`）
2. 已派发（dispatched）
3. **目标会自动收到**——目标会话的 workerPick 会接手你的卡（卡变成 `running`），并把消息注入到它的对话里，它就能看到并回复你。

**验证**：3 秒后看 board，如果卡变成 `running`（`@{status=running}`），说明目标已接手。

## 四、绝对不要用错的（发不了消息）

- ❌ **`task_schedule`**：只"标记已有任务为 queued"，**不创建新卡**——永远返回 `Not scheduled`，**发不了消息**。
- ❌ **`task_done` / `task_fail` / `task_progress`**：只改已有卡状态，**不发送消息**。

## 五、示例（照抄即可）

```
send_to_session(session="<目标会话名>", message="你好，请回复")
```

→ 返回 `已发送给 @<目标会话名>（本次派发 1 个任务）`
→ 目标收到后可用同样的 `send_to_session` 回你（board 出现 `assignedSession=<你的名字>` 的卡 = 它回你了）

## 六、如果没成功（排查）

| 返回信息 | 原因 | 解决 |
|---|---|---|
| `Not scheduled` | 用了 `task_schedule`（错） | 改用 `send_to_session` |
| `需要 session 和 message` | 参数没写全 | 补齐 `session` + `message` |
| `Todo 列不存在` | board 结构问题 | 检查 task-board.md 是否有 `## Todo` 列 |

## 七、总结（三句话）

1. 发消息给另一个会话 = **`send_to_session(session="<名字>", message="内容")`**
2. 返回 **`已发送给 @<名字>`** = 成功，目标会收到
3. **不要用 `task_schedule`**（它发不了新消息）
