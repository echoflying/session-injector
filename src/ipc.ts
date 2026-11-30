/**
 * session-injector / ipc.ts
 *
 * 跨进程通信（文件信号）：
 *
 *   [Dispatcher A]                          [Worker B]
 *   dispatcherTick() 派发任务               worker 轮询（默认5min）
 *        │                                      │
 *        └─ 写信号文件 signals/<session>.json ──┘ 检测到信号
 *             { taskIds, targetSession,           → 立即执行 do
 *               createdAt }                        （不等轮询）
 *
 * 原理：扩展不能跨进程发事件（EventBus 不暴露），
 *      但所有 session 共享同一文件系统。A 写信号文件，
 *      B 轮询检测到后立即触发 workerPick（`/tasks do`）。
 *
 * 信号文件位置：~/.pi/agent/session-injector/signals/<session>.json
 * 幂等：处理成功（taskIds 全部被接手）后删除信号文件。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import os from "node:os";

export const SIGNAL_DIR_RELATIVE = join("session-injector", "signals");

export interface DispatchSignal {
  /** 本次派发的任务 ID 列表 */
  taskIds: string[];
  /** 目标 session 名 */
  targetSession: string;
  /** 派发时间 ISO */
  createdAt: string;
}

/** 信号目录路径（与 config/board 同一 agent 目录） */
function signalDirPath(): string {
  try {
    const { getAgentDir } = require("@earendil-works/pi-coding-agent") as { getAgentDir: () => string };
    const agentDir = getAgentDir();
    if (agentDir) return resolve(agentDir, SIGNAL_DIR_RELATIVE);
  } catch { /* fallthrough */ }

  const sessionFile = process.env.PI_SESSION_FILE;
  if (sessionFile) {
    const sessionRoot = resolve(sessionFile, "..", "..", "..");
    if (sessionRoot.includes(".pi")) return resolve(sessionRoot, SIGNAL_DIR_RELATIVE);
  }
  return resolve(os.homedir(), ".pi", "agent", SIGNAL_DIR_RELATIVE);
}

function signalFilePath(sessionName: string): string {
  const safe = sessionName.replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(signalDirPath(), `${safe}.json`);
}

/**
 * A 端：向目标 session 发派发信号（写文件，覆盖式）。
 * @returns 写入的信号文件路径
 */
export function signalDispatch(sessionName: string, taskIds: string[]): string {
  const dir = signalDirPath();
  mkdirSync(dir, { recursive: true });
  const path = signalFilePath(sessionName);
  const signal: DispatchSignal = {
    taskIds,
    targetSession: sessionName,
    createdAt: new Date().toISOString(),
  };
  writeFileSync(path, JSON.stringify(signal, null, 2), "utf8");
  return path;
}

/**
 * B 端：读取是否有发给本 session 的信号。
 * @returns 信号对象，无则返回 undefined
 */
export function readSignal(sessionName: string): DispatchSignal | undefined {
  const path = signalFilePath(sessionName);
  try {
    if (!existsSync(path)) return undefined;
    const raw = JSON.parse(readFileSync(path, "utf8")) as DispatchSignal;
    // 只处理发给自己的信号
    if (raw.targetSession !== sessionName) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

/**
 * B 端：清除已处理的信号。
 */
export function clearSignal(sessionName: string): void {
  const path = signalFilePath(sessionName);
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch { /* best effort */ }
}

/**
 * 列出所有待处理信号（调试用）。
 */
export function listSignals(): DispatchSignal[] {
  const dir = signalDirPath();
  try {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter(f => f.endsWith(".json"))
      .map(f => {
        try {
          return JSON.parse(readFileSync(join(dir, f), "utf8")) as DispatchSignal;
        } catch {
          return null;
        }
      })
      .filter((s): s is DispatchSignal => s !== null);
  } catch {
    return [];
  }
}

/** 信号文件路径（供调试/展示） */
export function getSignalPath(sessionName: string): string {
  return signalFilePath(sessionName);
}
