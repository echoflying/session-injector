/**
 * session-injector — 类型定义
 *
 * 基于 pi-kanban0 的数据模型，增加任务调度所需的执行状态。
 * 存储格式保持 Markdown 不变（向后兼容），状态通过卡片元数据行表达：
 *
 *   - [ ] Download dataset
 *       @{status=queued}          ← 执行状态
 *       @{assignedSession=...}    ← 指派给哪个 session
 *       @{scheduled=...}          ← 计划调度时间（ISO）
 *       @{started=...}            ← 实际开始时间
 *       @{updated=...}            ← 最近一次进度上报时间
 *       @{progress=30}            ← 0-100 百分比（低频，业务决定）
 *       @{note=...}               ← 自由文本状态说明（B 提供）
 */

/** 任务执行状态机 */
export type TaskStatus =
  | "idle"        // 刚创建，未进入调度池
  | "queued"      // 已标记为待调度，等待 dispatcher 拾取
  | "dispatched"  // dispatcher 已注入任务给 worker（worker 尚未确认）
  | "running"     // worker 已确认开始执行
  | "paused"      // worker 主动暂停（可选）
  | "done"        // 完成
  | "failed"      // 失败（可重试）
  | "cancelled";  // 取消

/** 调度策略（第一阶段固定单执行器） */
export type DispatchPolicy = "single"; // 同一时间只允许一个 worker 执行

/** 卡片上任务相关的元数据（从 markdown 解析） */
export interface TaskMeta {
  status: TaskStatus;
  assignedSession?: string;
  scheduledAt?: string;
  startedAt?: string;
  updatedAt?: string;
  progress?: number;      // 0-100
  note?: string;          // 自由文本状态
  attempts?: number;      // 已尝试派发次数（防重复派发）
  labels?: string[];      // 兼容 pi-kanban0 的 #label 元数据
  bodyLines?: string[];   // 非元数据正文行
  via?: "print";          // 执行方式: --print spawn 的任务(供 settleFinishedRunning 精确判定)
}

// ── Kanban 基础类型（从 pi-kanban0 board-model.ts 移植）──────

export type LineEnding = "\n" | "\r\n" | "\r";

export interface RawBlock {
  kind: "raw";
  raw: string;
}

export interface KanbanCard {
  kind: "card";
  id: string;
  raw: string;
  title: string;
  checked: boolean;
}

export type ColumnBlock = RawBlock | KanbanCard;

export interface KanbanColumn {
  id: string;
  title: string;
  headingRaw: string;
  blocks: ColumnBlock[];
}

export interface KanbanDocument {
  prefix: string;
  columns: KanbanColumn[];
  eol: LineEnding;
}

/** 从卡片读取的完整任务视图 */
export interface TaskCard {
  cardId: string;
  title: string;
  column: string;
  body: string[];          // 非元数据正文行
  meta: TaskMeta;
  raw: string;
}

/** 从卡片读取的完整任务视图 */
export interface TaskView {
  cardId: string;
  title: string;
  column: string;
  body: string[];
  meta: TaskMeta;
  raw: string;
}

/** Worker 向系统汇报的进度（抽象机制，业务自定粒度） */
export interface TaskProgressReport {
  cardId: string;
  progress: number;        // 0-100
  note?: string;           // 业务自由文本，如 "downloading chunk 3/10"
  timestamp: string;
}

/** 派发结果 */
export type DispatchResult =
  | { ok: true; dispatchedAt: string }
  | { ok: false; reason: "no_worker" | "already_dispatched" | "not_queued" | "conflict" | string };

/** EventBus 频道 */
export const TaskEvents = {
  /** dispatcher 发现新任务，广播给所有 worker */
  taskScheduled: "session-injector:task-scheduled",
  /** dispatcher 已注入到目标 session */
  taskDispatched: "session-injector:task-dispatched",
  /** worker 报告进度 */
  taskProgress: "session-injector:task-progress",
  /** worker 完成任务 */
  taskDone: "session-injector:task-done",
  /** worker 失败 */
  taskFailed: "session-injector:task-failed",
  /** 调度器心跳（用于 UI 刷新） */
  tick: "session-injector:tick",
} as const;

/** EventBus 消息负载 */
export interface TaskScheduledPayload {
  cardId: string;
  title: string;
  column: string;
  assignedSession?: string;
}

export interface TaskDispatchedPayload {
  cardId: string;
  targetSession: string;
  dispatchedAt: string;
}

export interface TaskProgressPayload extends TaskProgressReport {
  sourceSession: string;
}

export interface TaskDonePayload {
  cardId: string;
  sourceSession: string;
  note?: string;
}

export interface TaskFailedPayload {
  cardId: string;
  sourceSession: string;
  reason: string;
}
