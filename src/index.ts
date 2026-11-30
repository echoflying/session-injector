/**
 * session-injector / index.ts
 *
 * 架构（纯文件系统 + 定时器，无跨进程事件依赖）：
 *
 *   [Dispatcher 任意 session]           [Worker session]
 *   定时扫描 Todo → CAS queued→dispatched   定时扫描 Dispatched → CAS running
 *   共享文件 ~/.pi/agent/session-injector/task-board.md
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Component, OverlayHandle, TUI } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { readFileSync, existsSync } from "node:fs";
import { BoardStore } from "./board-store.js";
import { findCard, readTaskMeta, setTaskMeta, completeCard, failCard, getCardBody } from "./board-helpers.js";
import { cardsIn } from "./cards-in.js";
import { globalBoardPath, ensureGlobalBoard } from "./project-board.js";
import { readConfig, writeConfig } from "./config.js";
import { listSessions, formatSessionList } from "./session-list.js";
import { signalDispatch, readSignal, clearSignal, getSignalPath } from "./ipc.js";
import { sendIpcNotify, startIpcServer, closeIpcServer, socketPath } from "./socket-ipc.js";
import { isSessionAlive, spawnRevivePrint, isPrinting, clearPrinting, resolveSessionFile, findSessionPid } from "./session-proc.js";
import type { TaskMeta } from "./types.js";

// ── 帮助函数 ──────────────────────────────────────────────────

/**
 * 页脚状态栏单行小字 + 5s 超时自动清空（避免 notify 气泡占用输入框上方空间）。
 * 仅用于非关键的自动状态通知（IPC 派发/信号/接手），真正错误仍用 notify。
 */
function setTransientStatus(ctx: any, text: string, key = "session-injector"): void {
  try {
    ctx.ui.setStatus(key, text);
    setTimeout(() => { try { ctx.ui.setStatus(key, ""); } catch { /* ignore */ } }, 5000);
  } catch { /* ignore */ }
}

function openStore(): BoardStore {
  return new BoardStore(globalBoardPath());
}

function extractUrl(body: string[]): string | undefined {
  for (const line of body) {
    const m = line.trim().match(/^(https?:\/\/\S+)/);
    if (m) return m[1];
  }
  return undefined;
}

/**
 * 生成纯任务指令文本（B 端 LLM 看到的内容，与用户直接输入无区别）。
 * 去掉任务管理痕迹：`- [ ]` 复选框、`@{...}` 元数据、`#` 注释、空行、
 * `[TASK_DISPATCHED]`/`ID:`/`Title:` 等前缀。只保留任务指令本身。
 */
function formatTaskInstruction(card: { title: string; body: string[] }): string {
  // body 每行：去复选框前缀、去元数据/注释、去空行
  const lines = card.body
    .map((l) => l.replace(/^-\s*\[[ xX]\]\s*/, ""))  // 去 `- [ ]` 复选框
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("@{") && !l.startsWith("#"));
  // 去掉与标题重复的行（标题本身是指令主体）
  const content = lines.filter((l) => l !== card.title);
  if (content.length === 0) return card.title;
  // 标题 + 附加内容（URL/描述等），格式同用户直接输入
  return [card.title, ...content].join("\n");
}

/**
 * 可靠地解析当前 session 名。
 * 优先级：
 *   1. ctx.getSessionName()（扩展 API）
 *   2. ctx.sessionManager.getSessionName()（运行时 session 管理器，最可靠）
 *   3. PI_SESSION_FILE 的 session_info.name
 *   4. session 目录名推导
 * 解决 getSessionName() 运行时返回 undefined 导致回退到随机 sess-XXX 的问题。
 */
function resolveSessionName(ctx: any): string {
  // 1. 扩展 API 提供的 session 名（若有效）
  try {
    const n = ctx.getSessionName?.();
    if (n && n.trim()) return n.trim();
  } catch { /* ignore */ }

  // 2. ctx.sessionManager（运行时最可靠）
  try {
    const n = ctx.sessionManager?.getSessionName?.();
    if (n && n.trim()) return n.trim();
  } catch { /* ignore */ }

  // 3. 从 sessionManager.getSessionFile() 或 PI_SESSION_FILE 的 session_info 条目解析
  let sessionFile: string | undefined;
  try { sessionFile = ctx.sessionManager?.getSessionFile?.() ?? process.env.PI_SESSION_FILE; } catch { /* ignore */ }
  if (!sessionFile) sessionFile = process.env.PI_SESSION_FILE;
  if (sessionFile) {
    try {
      const head = readFileSync(sessionFile, "utf8").slice(0, 65536);
      const m = head.match(/"type":"session_info"[^}]*"name":"([^"]+)"/);
      if (m && m[1]) return m[1];
    } catch { /* ignore */ }
  }

  // 4. 从 session 目录名推导（--<cwd>--<name>-- → <name>）
  if (sessionFile) {
    const dirName = sessionFile.split("/").slice(-2, -1)[0] ?? "";
    const decoded = dirName.replace(/^--/, "").replace(/--$/, "");
    if (decoded) return decoded;
  }

  return "unassigned";
}

// ── dispatcher / worker tick ────────────────────────────────────

/** 从 board 生成该 session 待执行指令(dispatched 任务,供 --print 执行) */
function buildInstruction(sessionName: string, taskIds: string[]): string | null {
  try {
    const store = openStore();
    const parts: string[] = [];
    for (const col of store.document.columns) {
      for (const card of cardsIn(col)) {
        const meta = readTaskMeta(card);
        if (meta.status !== "dispatched" || meta.assignedSession !== sessionName) continue;
        if (taskIds.length > 0 && !taskIds.includes(card.id)) continue;
        parts.push(formatTaskInstruction({ title: card.title, body: getCardBody(card) }));
      }
    }
    return parts.length > 0 ? parts.join("\n\n") : null;
  } catch { return null; }
}

/** spawn --print 后把任务标记为 running(--print 执行中) */
export function markDispatchedRunning(sessionName: string, taskIds: string[]): void {
  try {
    const store = openStore();
    store.mutate(doc => {
      for (const col of doc.columns) {
        for (const card of cardsIn(col)) {
          if (!taskIds.includes(card.id)) continue;
          setTaskMeta(doc, card.id, { status: "running", via: "print", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, "dispatched");
        }
      }
    });
  } catch { /* ignore */ }
}

/** running 任务的目标 session 已无活跃进程(--print 退出 / 无常驻) -> 自动标记 done */
export function settleFinishedRunning(): void {
  try {
    const store = openStore();
    const finished: string[] = [];
    for (const col of store.document.columns) {
      for (const card of cardsIn(col)) {
        const m = readTaskMeta(card);
        if (m.status !== "running" || !m.assignedSession) continue;
        if (m.via === "print") {
          // --print 模式: 状态文件消失（进程退出）即可视为完成
          if (isPrinting(m.assignedSession)) continue;
        } else if (m.via === "ipc") {
          // IPC 常驻接手: 目标 session 无常驻进程（用户关窗口/进程退出）视为完成
          if (findSessionPid(m.assignedSession) !== null) continue;
        } else {
          continue;  // 无 via（旧任务/未知）不自动收尾
        }
        finished.push(card.id);
      }
    }
    if (finished.length === 0) return;
    store.mutate(doc => {
      for (const id of finished) completeCard(doc, id, "auto: --print 已执行完成");
    });
    console.log(`[session-injector] settle: ${finished.length} 个 running 任务标记 done`);
  } catch { /* ignore */ }
}

export function dispatcherTick(): Array<{ cardId: string; title: string; targetSession: string }> {
  settleFinishedRunning();
  const store = openStore();
  const dispatched: Array<{ cardId: string; title: string; targetSession: string }> = [];
  try {
    store.mutate(doc => {
      const todoCol = doc.columns.find(c => c.title.toLowerCase() === "todo");
      if (!todoCol) return;
      for (const card of cardsIn(todoCol)) {
        const meta = readTaskMeta(card);
        if (meta.status !== "queued" || !meta.assignedSession) continue;
        if ((meta.attempts ?? 0) >= 3) continue;
        const ok = setTaskMeta(doc, card.id, {
          status: "dispatched",
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          attempts: (meta.attempts ?? 0) + 1,
        }, "queued");
        if (!ok) continue;
        dispatched.push({ cardId: card.id, title: card.title, targetSession: meta.assignedSession });
      }
    });
  } catch (e) {
    console.warn("[session-injector] dispatch conflict:", e instanceof Error ? e.message : String(e));
    // best-effort retry once
    try {
      const s2 = openStore();
      s2.mutate(doc => {
        const tc = doc.columns.find(c => c.title.toLowerCase() === "todo");
        if (!tc) return;
        for (const card of cardsIn(tc)) {
          const meta = readTaskMeta(card);
          if (meta.status !== "queued" || !meta.assignedSession) continue;
          if (setTaskMeta(doc, card.id, { status: "dispatched", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), attempts: (meta.attempts ?? 0) + 1 }, "queued")) {
            dispatched.push({ cardId: card.id, title: card.title, targetSession: meta.assignedSession });
          }
        }
      });
    } catch { /* ignore */ }
  }

  // 派发成功后：通过进程间通信主动通知目标 session（socket IPC，不等定时器）
  if (dispatched.length > 0) {
    const bySession = new Map<string, string[]>();
    for (const d of dispatched) {
      const arr = bySession.get(d.targetSession) ?? [];
      arr.push(d.cardId);
      bySession.set(d.targetSession, arr);
    }
    for (const [sessionName, taskIds] of bySession) {
      // ① 优先：socket IPC 主动通知（B 在线则秒级响应，不等定时器）
      try {
        sendIpcNotify(sessionName, {
          type: "dispatch",
          taskIds,
          targetSession: sessionName,
          createdAt: new Date().toISOString(),
        }).then((ok) => {
          if (ok) {
            console.log(`[session-injector] IPC 已通知 ${sessionName} (${taskIds.length} 任务)`);
          } else {
            // ② B 未监听 socket (进程可能不在线) -> 先检查是否真死, 再决定 spawn-revive + 信号文件
            isSessionAlive(sessionName).then((alive) => {
              if (!alive) {
                // 无常驻进程 -> 用 --print 模式拉起(执行完即退出, 用户 /resume 可接着同一 session)
                if (isPrinting(sessionName)) {
                  console.log(`[session-injector] ${sessionName} 的 --print 进程仍在执行, 跳过 spawn`);
                } else {
                  const instr = buildInstruction(sessionName, taskIds);
                  if (!instr) {
                    console.log(`[session-injector] ${sessionName} 无待执行指令, 跳过 spawn`);
                  } else {
                    const rev = spawnRevivePrint(sessionName, instr);
                    console.log(`[session-injector] ${sessionName} 无活跃进程, spawn --print ${rev.ok ? "已拉起 pid=" + rev.pid : "失败"}${rev.reason ? ": " + rev.reason : ""}`);
                    if (rev.ok) markDispatchedRunning(sessionName, taskIds);
                  }
                }
              }
              // 信号文件兜底 (目标启动后扫描 board 接管)
              try {
                const signalPath = signalDispatch(sessionName, taskIds);
                console.log(`[session-injector] IPC 失败, 信号文件已写至 ${sessionName} -> ${signalPath}`);
              } catch (e2) {
                console.warn(`[session-injector] 信号回退失败 ${sessionName}:`, e2 instanceof Error ? e2.message : String(e2));
              }
            });
          }
        });
      } catch (e) {
        // ③ 异常 → 信号文件兜底
        console.warn(`[session-injector] IPC 异常，转信号文件 ${sessionName}:`, e instanceof Error ? e.message : String(e));
        try {
          const signalPath = signalDispatch(sessionName, taskIds);
          console.log(`[session-injector] 信号文件已写至 ${sessionName} → ${signalPath}`);
        } catch { /* ignore */ }
      }
    }
  }

  return dispatched;
}

function workerPick(sessionName: string): Array<{ cardId: string; title: string; body: string[] }> {
  const store = openStore();
  const picked: Array<{ cardId: string; title: string; body: string[] }> = [];
  try {
    store.mutate(doc => {
      for (const col of doc.columns) {
        for (const card of cardsIn(col)) {
          const meta = readTaskMeta(card);
          if (meta.status !== "dispatched" || meta.assignedSession !== sessionName) continue;
          setTaskMeta(doc, card.id, { status: "running", via: "ipc", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, "dispatched");
          picked.push({ cardId: card.id, title: card.title, body: getCardBody(card) });
        }
      }
    });
  } catch { /* ignore conflict */ }
  return picked;
}

/**
 * 统一的 worker 执行一次逻辑（供 worker 轮询、do 命令、信号检测共用）。
 * 返回接手任务数；若检测到信号则先处理信号并立即执行。
 */
export function doWorkOnce(
  pi: { sendUserMessage: (content: unknown[], options?: { deliverAs?: string }) => void },
  sessionName: string,
  onNotify?: (msg: string, level?: string) => void,
): { picked: number; signaled: boolean } {
  // 1. 检查是否有 A 发来的信号（有则说明有任务刚派发给本 session，立即处理）
  const signal = readSignal(sessionName);
  const signaled = signal !== undefined;
  if (signal) {
    // 尝试立即接手信号中的任务
    onNotify?.(`检测到派发信号（${signal.taskIds.length} 任务），立即执行...`, "info");
  }

  // 2. 执行 workerPick（接手所有 dispatched 且属于本 session 的任务）
  const picked = workerPick(sessionName);

  // 3. 发送接手消息到 session（让 LLM 处理）
  //    只发送纯任务指令（同用户直接输入），不带任务管理/通讯痕迹
  for (const t of picked) {
    const instruction = formatTaskInstruction(t);
    try {
      pi.sendUserMessage([{ type: "text", text: instruction }], { deliverAs: "followUp" });
    } catch (e) {
      console.error("[session-injector] sendUserMessage error:", e instanceof Error ? e.message : String(e));
    }
  }

  // 4. 若信号中的任务已全部接手（或信号存在但无匹配任务），清除信号
  if (signaled) clearSignal(sessionName);

  return { picked: picked.length, signaled };
}

// ── 主入口 ──────────────────────────────────────────────────────

export default function taskScheduler(pi: ExtensionAPI): void {
  const DISPATCH_INTERVAL_MS = 10 * 60 * 1000;
  const WORKER_POLL_MS = 5 * 60 * 1000;
  const SIGNAL_CHECK_MS = 3 * 1000;  // 信号检测间隔（秒级响应，不等 5 分钟轮询）
  const SIGNAL_STALE_MS = 10 * 60 * 1000;  // 信号过期时间（防止残留信号反复触发）

  try { ensureGlobalBoard(); } catch { /* 已存在 */ }

  let dispatchTimer: ReturnType<typeof setInterval> | undefined;
  let signalTimer: ReturnType<typeof setInterval> | undefined;
  let workerInterval: ReturnType<typeof setInterval> | undefined;

  // ── 自动 IPC 监听（无需手动启动）──
  // B 进程加载扩展后，session 启动/恢复时自动监听 Unix socket。
  // A 派发任务后通过 socket IPC 主动通知，B 收到立即执行（不等定时器）。
  // 状态用 ctx.ui.setStatus 显示在状态栏（小字），不用 console.log/notify 大通知（避免盖住输入框）。
  let autoIpcClose: (() => void) | undefined;
  let ipcStatusCtx: any = null;   // 保存 session_start 的 ctx，用于 setStatus
  const setIpcStatus = (text: string | undefined) => {
    try {
      // setStatus(key, text) 在状态栏显示小字；text=undefined 清除
      if (ipcStatusCtx?.ui?.setStatus) ipcStatusCtx.ui.setStatus("session-injector", text);
      // 瞬时状态 5s 后自动清空（不常驻页脚），防"IPC 监听: xxx"占位干扰
      if (text) {
        setTimeout(() => {
          try { if (ipcStatusCtx?.ui?.setStatus) ipcStatusCtx.ui.setStatus("session-injector", undefined); } catch { /* ignore */ }
        }, 5000);
      }
    } catch { /* ignore */ }
  };
  const startAutoIpc = (ctx: any): void => {
    try {
      ipcStatusCtx = ctx;
      const sessionName = resolveSessionName(ctx);
      if (!sessionName || sessionName === "unassigned") return;
      // 已有监听且指向同一 session，不重复启动
      if (autoIpcClose) {
        console.log(`[session-injector] IPC 已在监听 (${sessionName})`);
        setIpcStatus(`IPC 监听: ${sessionName}`);
        return;
      }
      autoIpcClose = startIpcServer(sessionName, (taskIds) => {
        try {
          const result = doWorkOnce(
            pi,
            sessionName,
            (msg, level) => console.log(`[session-injector][${sessionName}] ${msg}`),
          );
          console.log(`[session-injector] IPC 收到派发（${taskIds.length} 任务）: 接手 ${result.picked} 个（${sessionName}）`);
          if (result.picked > 0) setIpcStatus(`IPC: ${sessionName} 接手 ${result.picked} 任务`);
        } catch (e) { console.error("[session-injector] auto-ipc dispatch error:", e); }
      });
      console.log(`[session-injector] 自动 IPC 监听已启动: ${sessionName}`);
      setIpcStatus(`IPC 监听: ${sessionName}`);
    } catch (e) {
      console.warn("[session-injector] 自动 IPC 启动失败:", e instanceof Error ? e.message : String(e));
      setIpcStatus(`IPC 失败`);
    }
  };

  // session 启动/恢复时自动监听（startup/resume/reload/new/fork）
  pi.on("session_shutdown", (event, ctx) => {
    // --print 进程退出时清理状态文件(防重复拉起的精确判据)
    try {
      const n = resolveSessionName(ctx);
      if (n) clearPrinting(n);
    } catch { /* ignore */ }
    // session 切换/退出时关闭旧 IPC 监听(否则旧 socket 残留, 会让 findSessionPid 误判旧 session 还活着)
    try { closeIpcServer(); autoIpcClose?.(); autoIpcClose = undefined; ipcStatusCtx = null; } catch { /* ignore */ }
  });

  pi.on("session_start", (event, ctx) => {
    // 清理旧的监听（session 切换时重新绑定）
    if (autoIpcClose) { try { autoIpcClose(); } catch { /* ignore */ } autoIpcClose = undefined; }
    startAutoIpc(ctx);
  });

  // 当前 session 文件路径（用于标识 isCurrent）
  const currentSessionFile = process.env.PI_SESSION_FILE;

  /** 创建任务到指定 session 列（供 /tasks send 使用） */
  function addTask(title: string, assignedSession: string, column = "Todo"): boolean {
    const store = openStore();
    let ok = false;
    store.mutate(doc => {
      const col = doc.columns.find(c => c.title.toLowerCase() === column.toLowerCase());
      if (!col) return;
      col.blocks.push({
        kind: "card", id: `card-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        raw: `- [ ] ${title}\n    @{status=queued}\n    @{assignedSession=${assignedSession}}\n    @{scheduled=${new Date().toISOString()}}\n`,
        title, checked: false,
      });
      ok = true;
    });
    return ok;
  }

  // tool: task_schedule
  pi.registerTool({
    name: "task_schedule",
    description: "将任务标记为待调度（status=queued）。需 @{assignedSession=<session>}。",
    parameters: {
      type: "object", required: ["card"],
      properties: {
        card: { type: "string", description: "任务标题" },
        column: { type: "string", description: "所在列（默认 Todo）" },
      },
    },
    execute(_id, params, _sig, _upd, _ctx) {
      const store = openStore();
      const colName = String(params.column ?? "Todo").toLowerCase();
      let ok = false;
      store.mutate(doc => {
        const col = doc.columns.find(c => c.title.toLowerCase() === colName);
        if (!col) return;
        const card = cardsIn(col).find(c => c.title.includes(String(params.card)));
        if (!card) return;
        const meta = readTaskMeta(card);
        if (!meta.assignedSession) throw new Error("Missing @{assignedSession=...}");
        ok = !!setTaskMeta(doc, card.id, { status: "queued" }, "idle");
      });
      if (!ok) throw new Error(`Not scheduled (check title or already queued)`);
      return { content: [{ type: "text", text: `Queued "${params.card}".` }] };
    },
  });

  // tool: task_progress
  pi.registerTool({
    name: "task_progress",
    description: "汇报进度（0-100）。需在 running 状态调用。",
    parameters: {
      type: "object", required: ["card", "progress"],
      properties: {
        card: { type: "string" }, progress: { type: "number" }, note: { type: "string" },
      },
    },
    execute(_id, params, _sig, _upd, _ctx) {
      const store = openStore();
      store.mutate(doc => {
        const all = doc.columns.flatMap(c => cardsIn(c));
        const card = all.find(c => c.title.includes(String(params.card)));
        if (!card) throw new Error(`Not found: ${params.card}`);
        const meta = readTaskMeta(card);
        if (meta.status !== "running") throw new Error(`Not running: ${meta.status}`);
        setTaskMeta(doc, card.id, {
          progress: Math.max(0, Math.min(100, Number(params.progress))),
          note: params.note as string | undefined,
          updatedAt: new Date().toISOString(),
        }, "running");
      });
      return { content: [{ type: "text", text: `Progress: ${params.progress}%` }] };
    },
  });

  // tool: task_done
  pi.registerTool({
    name: "task_done",
    description: "标记任务完成。",
    parameters: {
      type: "object", required: ["card"],
      properties: { card: { type: "string" }, note: { type: "string" } },
    },
    execute(_id, params, _sig, _upd, _ctx) {
      const store = openStore();
      store.mutate(doc => {
        const all = doc.columns.flatMap(c => cardsIn(c));
        const card = all.find(c => c.title.includes(String(params.card)));
        if (!card) throw new Error(`Not found: ${params.card}`);
        completeCard(doc, card.id, params.note as string | undefined);
      });
      return { content: [{ type: "text", text: `"${params.card}" done.` }] };
    },
  });

  // tool: task_fail
  pi.registerTool({
    name: "task_fail",
    description: "标记任务失败并说明原因。",
    parameters: {
      type: "object", required: ["card", "reason"],
      properties: { card: { type: "string" }, reason: { type: "string" } },
    },
    execute(_id, params, _sig, _upd, _ctx) {
      const store = openStore();
      store.mutate(doc => {
        const all = doc.columns.flatMap(c => cardsIn(c));
        const card = all.find(c => c.title.includes(String(params.card)));
        if (!card) throw new Error(`Not found: ${params.card}`);
        failCard(doc, card.id, String(params.reason));
      });
      return { content: [{ type: "text", text: `"${params.card}" failed.` }] };
    },
  });

  // tool: send_to_session（SESSION-SESSION 通信：创建卡 + 立即派发 + IPC 通知目标）
  pi.registerTool({
    name: "send_to_session",
    description: "发消息给另一个会话（创建任务卡并立即派发，目标会话的 LLM 会收到并处理）。跨会话通信用。",
    parameters: {
      type: "object", required: ["session", "message"],
      properties: {
        session: { type: "string", description: "目标会话名" },
        message: { type: "string", description: "要发送的消息内容" },
      },
    },
    execute(_id, params, _sig, _upd, _ctx) {
      const session = String(params.session ?? "").trim();
      const message = String(params.message ?? "").trim();
      if (!session || !message) throw new Error("需要 session 和 message");
      const ok = addTask(message, session, "Todo");
      if (!ok) throw new Error("Todo 列不存在，无法创建任务");
      const d = dispatcherTick();
      return { content: [{ type: "text", text: `已发送给 @${session}（本次派发 ${d.length} 个任务）` }] };
    },
  });

  // ── /tasks 命令 ──────────────────────────────────────────────
  pi.registerCommand("tasks", {
    description: "任务调度器管理",
    handler(args, ctx) {
      const [sub, ...rest] = args.trim().split(/\s+/);

      switch (sub) {
        // ── Dispatcher 命令（仅 admin/dispatcher session 使用）──
        // ── Loop 收发轮询开关（兜底：分派 + 接手）──
        case "loop": {
          const arg = rest[0]?.trim();
          if (!arg) {
            ctx.ui.notify(
              "Loop 状态:\n  分派轮询（10min dispatcherTick）: " + (dispatchTimer ? "on" : "off") + "\n  信号检测（3s）: " + (signalTimer ? "on" : "off") + "\n  接手轮询（5min）: " + (workerInterval ? "on" : "off") + "\n\n正常靠 IPC（A 推送 → B auto-listen 秒级），Loop 只是兜底。",
              "info"
            );
            break;
          }
          if (arg === "on") {
            const mySession = resolveSessionName(ctx);
            if (!dispatchTimer) dispatchTimer = setInterval(() => {
              try { const d = dispatcherTick(); if (d.length > 0) setTransientStatus(ctx, "派发: " + d.map(x => x.title).join(", ")); } catch (e) { console.error("[session-injector] dispatch error:", e); }
            }, DISPATCH_INTERVAL_MS);
            if (!signalTimer) signalTimer = setInterval(() => {
              try {
                const s = readSignal(mySession);
                if (!s) return;
                if (Date.now() - new Date(s.createdAt).getTime() > SIGNAL_STALE_MS) { clearSignal(mySession); return; }
                doWorkOnce(pi, mySession, (m) => setTransientStatus(ctx, m));
              } catch (e) { console.error("[session-injector] signal error:", e); }
            }, SIGNAL_CHECK_MS);
            if (!workerInterval) workerInterval = setInterval(() => {
              try { doWorkOnce(pi, mySession, (m) => setTransientStatus(ctx, m)); } catch (e) { console.error("[session-injector] worker error:", e); }
            }, WORKER_POLL_MS);
            ctx.ui.notify("Loop 已开启（分派 10min + 信号 3s + 接手 5min），会话: " + mySession, "info");
            break;
          }
          if (arg === "off") {
            if (dispatchTimer) { clearInterval(dispatchTimer); dispatchTimer = undefined; }
            if (signalTimer) { clearInterval(signalTimer); signalTimer = undefined; }
            if (workerInterval) { clearInterval(workerInterval); workerInterval = undefined; }
            ctx.ui.notify("Loop 已关闭（收发轮询停止，仅靠 IPC）", "info");
            break;
          }
          ctx.ui.notify("用法: /tasks loop [on|off]（无参查状态）", "warning");
          break;
        }

        case "session": {
          const target = rest.join(" ").trim();
          if (!target) {
            // 无参数 → 列出所有 session
            const sessions = listSessions(currentSessionFile);
            ctx.ui.notify(formatSessionList(sessions, currentSessionFile), "info");
          } else {
            // 设置能力已移除：任务请用 @{assignedSession=name} 指定
            ctx.ui.notify(`设置工作 session 已移除。请在任务中用 @{assignedSession=${target}} 指定目标。`, "info");
          }
          break;
        }

        // ── 任务操作命令 ──
        // ── 发送任务（创建 + 立即派发 + IPC 通知，一步到位）──
        case "send": {
          const session = rest[0]?.trim();
          const prompt = rest.slice(1).join(" ").trim();
          if (!session || !prompt) {
            ctx.ui.notify("用法: /tasks send <session> <prompt>", "warning");
            break;
          }
          const ok = addTask(prompt, session, "Todo");
          if (!ok) { ctx.ui.notify("发送失败: Todo 列不存在。请确保 task-board.md 中有 ## Todo 列。", "error"); break; }
          const d = dispatcherTick();
          ctx.ui.notify("已创建并派发: \"" + prompt + "\" → @" + session + "（本次派发 " + d.length + " 个任务，IPC 已通知）", "info");
          break;
        }

        case "status": {
          // 查状态时先自动收尾（--print 已完成的任务标 done），不用等 loop
          try { settleFinishedRunning(); } catch { /* ignore */ }
          const args = rest.join(" ").trim();
          // -v 标志：显示所有任务的完整信息
          const verbose = args === "-v" || args.startsWith("-v ");
          const cardName = verbose ? args.slice(2).trim() : args;
          try {
            const store = openStore();
            const all = store.document.columns.flatMap(c => cardsIn(c));

            // 无参数 → 列出所有任务
            if (!cardName) {
              if (all.length === 0) {
                ctx.ui.notify("暂无任务。用 /tasks send <session> <prompt> 发送。", "warning");
                break;
              }
              const lines: string[] = [];
              lines.push(`共 ${all.length} 个任务：`);
              lines.push("");
              for (const c of all) {
                const meta = readTaskMeta(c);
                if (verbose) {
                  // -v：完整详细信息
                  const status = (meta.status ?? "idle").toUpperCase();
                  const prog = meta.progress != null ? `${meta.progress}%` : "-";
                  const assign = meta.assignedSession ?? "未指定";
                  const upd = meta.updatedAt ?? "-";
                  const sched = meta.scheduledAt ?? "-";
                  const start = meta.startedAt ?? "-";
                  lines.push(`● ${c.title}`);
                  lines.push(`   状态: ${status} | 进度: ${prog}`);
                  lines.push(`   指派: @${assign}`);
                  lines.push(`   计划: ${sched}`);
                  lines.push(`   开始: ${start}`);
                  lines.push(`   更新: ${upd}`);
                  lines.push("");
                } else {
                  const status = (meta.status ?? "idle").toUpperCase();
                  const prog = meta.progress != null ? ` ${meta.progress}%` : "";
                  const assign = meta.assignedSession ? ` @${meta.assignedSession}` : "";
                  lines.push(`  [${status}]${prog} ${c.title}${assign}`);
                }
              }
              ctx.ui.notify(lines.join("\n"), "info");
              break;
            }

            // 有参数 → 查询单个任务
            const found = all.find(c => c.title.includes(cardName));
            if (!found) { ctx.ui.notify(`未找到: ${cardName}`, "error"); return; }
            const meta = readTaskMeta(found);
            if (verbose) {
              // -v + 卡标题：单个任务完整信息
              const status = (meta.status ?? "idle").toUpperCase();
              const prog = meta.progress != null ? `${meta.progress}%` : "-";
              const assign = meta.assignedSession ?? "未指定";
              const upd = meta.updatedAt ?? "-";
              const sched = meta.scheduledAt ?? "-";
              const start = meta.startedAt ?? "-";
              ctx.ui.notify(
                `● ${found.title}\n` +
                `状态: ${status} | 进度: ${prog}\n` +
                `指派: @${assign}\n` +
                `计划: ${sched}\n` +
                `开始: ${start}\n` +
                `更新: ${upd}`,
                "info",
              );
            } else {
              ctx.ui.notify(
                `[${(meta.status ?? "idle").toUpperCase()}] ${found.title}\n` +
                `进度: ${meta.progress ?? "-"}%\n` +
                `指派: ${meta.assignedSession ?? "未指定"}\n` +
                `更新: ${meta.updatedAt ?? "-"}`,
                "info",
              );
            }
          } catch (e) {
            ctx.ui.notify(`错误: ${e instanceof Error ? e.message : String(e)}`, "error");
          }
          break;
        }

        // ── Help ──
        case "help":
        case "": {
          ctx.ui.notify(
            `session-injector 命令清单：

  ╔════════════════════════════ 命令 ═══════════════════════════╗
  ║ /tasks send <session> <prompt>  发送任务并立即派发（IPC 秒级通知）║
  ║ /tasks loop [on|off]           收发轮询开关；无参查状态        ║
  ║ /tasks session                 列出所有 session              ║
  ║ /tasks status [-v]             任务状态；-v 显示完整详情      ║
  ║ /tasks help                    显示此帮助                    ║
  ╚════════════════════════════════════════════════════════════╝

  说明：
  · 正常靠 IPC：A send → sendIpcNotify 推送 B，B 的 session_start 已自动监听（秒级接手）
  · /tasks loop 只是兜底：IPC 失败时的轮询（分派 10min + 信号 3s + 接手 5min）

  AI 工具（LLM 调用）：task_schedule · task_progress · task_done · task_fail`,
            "info",
          );
          break;
        }

        default: {
          ctx.ui.notify("未知子命令。输入 /tasks help 查看全部。", "warning");
        }
      }
    },
  });
}
