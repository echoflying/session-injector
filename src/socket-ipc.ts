/**
 * session-injector / socket-ipc.ts
 *
 * 真正的进程间通信（Unix domain socket IPC）：
 *
 *   [Dispatcher A]                        [Worker B]
 *   dispatcherTick() 派发任务             session_start 自动监听 socket（/tasks loop on 兜底）
 *        │                                      │
 *        ├─ ①主动连接 B 的 socket ──────────────┤
 *        │    发 {type:"dispatch",taskIds}      │  收到消息
 *        │     （不依赖 B 定时器）              │  立即执行 doWorkOnce
 *        │                                      │  （秒级响应）
 *        └─ ②fallback 写信号文件 ──────────────┘  若 A 连接失败（B 未监听）
 *                                              （文件信号兜底）
 *
 * 原理：扩展不能跨进程发事件，但 node:net 的 Unix domain socket
 *      支持跨进程双向通信（已验证）。B 监听 socket，A 派发后
 *      **主动**通知 B，B 收到立即处理——无需等定时器轮询。
 *
 * socket 路径：~/.pi/agent/session-injector/sockets/<session>.sock
 * 协议：JSON 行（每行一个 JSON 对象，\n 分隔，避免粘包）。
 */
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import net from "node:net";
import os from "node:os";

export const SOCKET_DIR_RELATIVE = join("session-injector", "sockets");

export interface IpcMessage {
  type: "dispatch" | "ping";
  /** 本次派发的任务 ID 列表 */
  taskIds?: string[];
  /** 目标 session 名 */
  targetSession?: string;
  /** 派发时间 ISO */
  createdAt?: string;
}

/** socket 目录路径（与 config/board/signals 同一 agent 目录） */
function socketDirPath(): string {
  try {
    const { getAgentDir } = require("@earendil-works/pi-coding-agent") as { getAgentDir: () => string };
    const agentDir = getAgentDir();
    if (agentDir) return resolve(agentDir, SOCKET_DIR_RELATIVE);
  } catch { /* fallthrough */ }

  const sessionFile = process.env.PI_SESSION_FILE;
  if (sessionFile) {
    const sessionRoot = resolve(sessionFile, "..", "..", "..");
    if (sessionRoot.includes(".pi")) return resolve(sessionRoot, SOCKET_DIR_RELATIVE);
  }
  return resolve(os.homedir(), ".pi", "agent", SOCKET_DIR_RELATIVE);
}

/** 本 session 的 socket 路径 */
export function socketPath(sessionName: string): string {
  const safe = sessionName.replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(socketDirPath(), `${safe}.sock`);
}

/**
 * B 端：启动 Unix socket 服务器，监听本 session 的派发通知。
 * 收到 dispatch 消息时调用 onDispatch(taskIds)。
 * @returns 关闭函数（供 /tasks stop 或进程退出时调用）
 */
// 模块级追踪当前 IPC 监听: session 切换时能关掉旧监听(防旧 socket 残留被 findSessionPid 误判为活)
let currentServer: net.Server | null = null;
let currentPath: string | null = null;

/** 关闭当前 IPC 监听(close server + unlink socket 文件) */
export function closeIpcServer(): void {
  if (currentServer) { try { currentServer.close(); } catch { /* ignore */ } currentServer = null; }
  if (currentPath) { try { if (existsSync(currentPath)) unlinkSync(currentPath); } catch { /* ignore */ } currentPath = null; }
}

export function startIpcServer(
  sessionName: string,
  onDispatch: (taskIds: string[]) => void,
): () => void {
  // session 切换/重启监听前, 先关掉同进程内已有的监听
  closeIpcServer();
  const dir = socketDirPath();
  mkdirSync(dir, { recursive: true });
  const path = socketPath(sessionName);

  // 清理可能残留的旧 socket 文件
  try { if (existsSync(path)) unlinkSync(path); } catch { /* ignore */ }

  const server = net.createServer((sock) => {
    let buffer = "";
    sock.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      // 按行解析（JSON 行协议）
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as IpcMessage;
          if (msg.type === "dispatch" && Array.isArray(msg.taskIds)) {
            onDispatch(msg.taskIds);
          }
        } catch { /* 忽略非法行 */ }
      }
    });
    sock.on("error", () => { /* 客户端断开 */ });
  });

  server.listen(path, () => {
    console.log(`[session-injector] IPC server 监听: ${path}`);
  });
  server.on("error", (e) => {
    console.warn(`[session-injector] IPC server 错误: ${e.message}`);
  });
  currentServer = server;
  currentPath = path;

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    try { server.close(); } catch { /* ignore */ }
    try { if (existsSync(path)) unlinkSync(path); } catch { /* ignore */ }
    if (currentServer === server) currentServer = null;
    if (currentPath === path) currentPath = null;
  };

  // 进程退出时自动清理
  process.once("exit", close);

  return close;
}

/**
 * A 端：主动连接 B 的 socket 并发送派发通知（短连接，每次派发新建）。
 * @returns true=发送成功（B 在线并处理）；false=B 未监听/失败（调用方应 fallback 到信号文件）
 */
export function sendIpcNotify(sessionName: string, msg: IpcMessage, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const path = socketPath(sessionName);
    if (!existsSync(path)) {
      resolvePromise(false);
      return;
    }
    const client = net.createConnection(path);
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      try { client.destroy(); } catch { /* ignore */ }
      resolvePromise(ok);
    };

    const timer = setTimeout(() => finish(false), timeoutMs);
    client.on("connect", () => {
      // 发送 JSON 行
      client.write(JSON.stringify(msg) + "\n", () => {
        clearTimeout(timer);
        // 发送后短暂等待对端处理（可选），然后关闭
        setTimeout(() => finish(true), 50);
      });
    });
    client.on("error", () => finish(false));
    client.on("close", () => finish(true));
  });
}
