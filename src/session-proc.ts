// session-proc.ts - session 进程存活检测 + spawn-revive(可靠判据)
//
// 背景:PI_SESSION_FILE 环境变量只有 pi --mode rpc 进程会设置,交互式 pi 不设,
//       cmdline 只显示 "pi",进程不持有 JSONL fd,fuser/lsof 不可用.
// 可靠判据:session 名 -> sockets/<name>.sock -> /proc/net/unix inode -> /proc/<pid>/fd -> PID
'use strict';
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";

const SOCKET_DIR = path.join(os.homedir(), ".pi", "agent", "session-injector", "sockets");
const SESSIONS_DIR = path.join(os.homedir(), ".pi", "agent", "sessions");
// pi 二进制：优先用环境变量 PI_BIN，否则依赖 PATH（GitHub 等环境无固定安装路径）
const PI_BIN = process.env.PI_BIN ?? "pi";

/** socket 文件路径 */
export function sessionSocket(sessionName: string): string {
  return path.join(SOCKET_DIR, sessionName + ".sock");
}

/** 1. session 名 -> session 文件路径(扫描 sessions 目录,head 找 session_info.name) */
export function resolveSessionFile(sessionName: string): string | null {
  try {
    for (const dir of fs.readdirSync(SESSIONS_DIR)) {
      const full = path.join(SESSIONS_DIR, dir);
      try {
        for (const f of fs.readdirSync(full)) {
          if (!f.endsWith(".jsonl")) continue;
          const fp = path.join(full, f);
          const head = fs.readFileSync(fp, "utf8").slice(0, 65536);
          if (head.includes(`"name":"${sessionName}"`) || head.includes(`"name": "${sessionName}"`)) return fp;
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return null;
}

/** 2. socket 可连(行为判据:connect 成功 = 有进程监听) */
export function isSocketAlive(sessionName: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = sessionSocket(sessionName);
    if (!fs.existsSync(sock)) return resolve(false);
    const s = net.createConnection(sock);
    let done = false;
    const finish = (ok: boolean) => { if (!done) { done = true; try { s.destroy(); } catch {} resolve(ok); } };
    s.on("connect", () => finish(true));
    s.on("error", () => finish(false));
    setTimeout(() => finish(false), timeoutMs);
  });
}

/** 3. /proc/net/unix 找 socket inode -> 遍历 /proc/<pid>/fd 定位 PID(最可靠,交互式 pi 也适用) */
export function findSessionPid(sessionName: string): number | null {
  try {
    const sock = sessionSocket(sessionName);
    const netUnix = fs.readFileSync("/proc/net/unix", "utf8");
    // 收集该 sock 的所有 inode(监听 + 已有连接)
    const inodes = new Set<number>();
    for (const line of netUnix.split("\n")) {
      if (line.includes(sock)) {
        const fields = line.trim().split(/\s+/);
        // /proc/net/unix 列: Num RefCount Protocol Flags Type St Inode Path
        const inode = parseInt(fields[6] || "", 10);
        if (!isNaN(inode)) inodes.add(inode);
      }
    }
    if (inodes.size === 0) return null;
    // 同一路径可能残留多个 socket(旧进程 session 切换后未 close 的监听),
    // inode 越大越是最近 bind 的 -> 按 inode 降序, 优先返回最新 socket 的持有者
    const sortedInodes = [...inodes].sort((a, b) => b - a);
    const holders = new Map<number, number>();
    for (const pid of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const fds = fs.readdirSync("/proc/" + pid + "/fd");
        for (const fd of fds) {
          const target = fs.readlinkSync("/proc/" + pid + "/fd/" + fd);
          const m = target.match(/^socket:\[(\d+)\]$/);
          if (!m) continue;
          const ino = parseInt(m[1], 10);
          if (!holders.has(ino) && inodes.has(ino)) holders.set(ino, parseInt(pid, 10));
        }
      } catch { /* ignore */ }
    }
    for (const ino of sortedInodes) {
      const pid = holders.get(ino);
      if (pid !== undefined) return pid;
    }
  } catch { /* ignore */ }
  return null;
}

/** 综合:session 是否存活(socket 可连 或 /proc/net/unix 定位到 PID) */
export async function isSessionAlive(sessionName: string): Promise<boolean> {
  if (await isSocketAlive(sessionName)) return true;
  return findSessionPid(sessionName) !== null;
}

// ── --print 进程状态跟踪(防重复拉起,精确判据)─────────────────────
// 为什么不用 cmdline: 实测 pi 进程 argv 只剩 "pi"(pi 自身改 argv),
//   --print/--session 参数查不到,所以改用"状态文件 + pid 存活"。

const STATE_DIR = path.join(os.homedir(), ".pi", "agent", "session-injector");

function printStateFile(sessionName: string): string {
  return path.join(STATE_DIR, "printing-" + sessionName.replace(/[^\w-]/g, "_") + ".json");
}

export function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** 是否有 --print 进程正在执行该 session(状态文件存在且 pid 还活着;pid 死了则自动清理) */
export function isPrinting(sessionName: string): boolean {
  try {
    const p = printStateFile(sessionName);
    if (!fs.existsSync(p)) return false;
    const st = JSON.parse(fs.readFileSync(p, "utf8")) as { pid?: number; at?: string };
    if (!st.pid || !isPidAlive(st.pid)) {
      try { fs.unlinkSync(p); } catch { /* ignore */ }
      console.log(`[session-injector] ${sessionName} 的 --print 进程已退出, 状态文件已清理 (pid=${st.pid})`);
      return false;
    }
    return true;
  } catch { return false; }
}

/** spawn --print 前登记(覆盖启动窗口:进程刚起、socket 还没监听时也能防重复) */
export function markPrinting(sessionName: string, pid: number): void {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(printStateFile(sessionName), JSON.stringify({ pid, at: new Date().toISOString() }), "utf8");
  } catch (e) { console.warn("[session-injector] markPrinting 失败:", e); }
}

/** --print 进程退出时(扩展的 session_shutdown)调用,清理状态 */
export function clearPrinting(sessionName: string): void {
  try {
    const p = printStateFile(sessionName);
    if (fs.existsSync(p)) { fs.unlinkSync(p); console.log(`[session-injector] ${sessionName} --print 完成, 状态文件已清理`); }
  } catch { /* ignore */ }
}

/**
 * spawn-revive(--print 模式):
 *   pi --print --session <file> @<prompt>  → 读该 session 完整历史 → LLM 执行指令
 *   → 对话追加写入同一 session 文件 → 进程退出(socket 释放)。
 * 这样用户后续 /resume 该 session 可接着之前的内容,且不会双进程并存。
 */
export function spawnRevivePrint(sessionName: string, instruction: string): { ok: boolean; pid?: number; file?: string; reason?: string } {
  try {
    if (isPrinting(sessionName)) return { ok: false, reason: "已有 --print 进程在执行, 跳过" };
    const file = resolveSessionFile(sessionName);
    if (!file) return { ok: false, reason: `找不到 ${sessionName} 的 session 文件` };
    // 指令写入临时文件,用 @path 传入(避免命令行长度/引号问题)
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const promptFile = path.join(STATE_DIR, "print-prompt-" + sessionName.replace(/[^\w-]/g, "_") + ".txt");
    fs.writeFileSync(promptFile, instruction, "utf8");
    // --print 进程的 stdout/stderr 重定向到日志(默认 ignore 会丢掉报错原因)
    const logFd = fs.openSync(path.join(STATE_DIR, "print-" + sessionName.replace(/[^\w-]/g, "_") + ".log"), "a");
    fs.writeSync(logFd, "\n=== " + new Date().toISOString() + " spawn --print " + sessionName + " (file=" + file + ") ===\n");
    const child = spawn(PI_BIN, ["--print", "--session", file, "@" + promptFile], {
      stdio: ["ignore", logFd, logFd], detached: true, cwd: "/",
    });
    fs.closeSync(logFd);
    child.unref();
    markPrinting(sessionName, child.pid ?? -1);
    console.log(`[session-injector] spawn-revive(--print) ${sessionName}: pid=${child.pid} file=${file}`);
    return { ok: true, pid: child.pid, file };
  } catch (e) {
    console.warn(`[session-injector] spawn-revive(--print) 失败 ${sessionName}:`, e instanceof Error ? e.message : String(e));
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}
