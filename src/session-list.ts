/**
 * session-injector / session-list.ts
 * 列出 ~/.pi/agent/sessions/ 下所有 session，解析 name + lastActivity。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import os from "node:os";

const AGENT_DIR = resolve(os.homedir(), ".pi");
const SESSIONS_ROOT = join(AGENT_DIR, "agent", "sessions");

export interface SessionEntry {
  /** 显示名（来自 session_info.name） */
  name: string;
  /** session 文件路径 */
  filePath: string;
  /** 所在目录（编码后的 cwd） */
  dir: string;
  /** 最后活动时间戳 ms；若无法读取则为 NaN */
  lastActivityMs: number;
  /** 是否等于当前进程的 PI_SESSION_FILE */
  isCurrent: boolean;
}

/** 从 session jsonl 头部 64KB 提取 session_info.name */
function parseName(content: string): string | undefined {
  // 优先匹配完整 JSON：{"type":"session_info","name":"xxx",...}
  const m = content.match(/"type":"session_info"[^}]*"name":"([^"]+)"/);
  if (m) return m[1];
  // 备选：直接找 name 字段
  const n = content.match(/"name":"([^"]+)"/);
  return n?.[1];
}

/** 从 session jsonl 尾部 64KB 提取最后一次 LLM 活动的 timestamp */
function parseLastActivity(content: string): number {
  // 找最后一个带 timestamp 的 entry
  let ts = NaN;
  // 简单策略：扫尾部所有可能的时间戳
  const tail = content.slice(-65536);
  let i = 0;
  while (i < tail.length) {
    const pos = tail.indexOf('"timestamp"', i);
    if (pos === -1) break;
    const colon = tail.indexOf(':', pos);
    const quote1 = tail.indexOf('"', colon + 1);
    const quote2 = tail.indexOf('"', quote1 + 1);
    if (quote1 === -1 || quote2 === -1) { i = quote1 + 1; continue; }
    const isoStr = tail.slice(quote1 + 1, quote2);
    const ms = Date.parse(isoStr);
    if (!isNaN(ms)) ts = ms;
    i = quote2 + 1;
  }
  return ts;
}

/** 相对时间的可读表示（如 "5分钟前"、"2小时前"） */
function relTime(ms: number): string {
  if (isNaN(ms)) return "?";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}小时前`;
  return `${Math.floor(diff / 86_400_000)}天前`;
}

/**
 * 扫描 ~/.pi/agent/sessions/ 列出所有 session。
 * @param currentSessionFile 当前进程的 PI_SESSION_FILE（来自 process.env），用于标记 isCurrent
 */
export function listSessions(currentSessionFile?: string): SessionEntry[] {
  if (!existsSync(SESSIONS_ROOT)) return [];

  const entries: SessionEntry[] = [];
  const dirs = readdirSync(SESSIONS_ROOT).sort().reverse(); // 最新在前

  for (const dir of dirs) {
    const dirPath = join(SESSIONS_ROOT, dir);
    try {
      const stats = require("node:fs").statSync(dirPath);
      if (!stats.isDirectory()) continue;
    } catch { /* skip */ }

    // 找最新的 .jsonl 文件作为代表
    const files = readdirSync(dirPath)
      .filter(f => f.endsWith(".jsonl"))
      .sort()
      .reverse();
    if (files.length === 0) continue;

    const latestFile = join(dirPath, files[0]);
    let name: string | undefined;
    let lastActivityMs = NaN;
    try {
      const headBuf = readFileSync(latestFile, "utf8").slice(0, 65536);
      name = parseName(headBuf);
    } catch { /* ignore */ }

    try {
      const tailBuf = readFileSync(latestFile, "utf8").slice(-65536);
      lastActivityMs = parseLastActivity(tailBuf);
    } catch { /* ignore */ }

    const displayName = name || dir.replace(/^--/, "").replace(/--$/, "");
    const isCurrent = currentSessionFile === latestFile;

    entries.push({
      name: displayName,
      filePath: latestFile,
      dir,
      lastActivityMs,
      isCurrent,
    });
  }
  return entries;
}

/**
 * 将 session 列表格式化为字符串输出（用于 notify）。
 */
export function formatSessionList(sessions: SessionEntry[], currentSessionFile?: string): string {
  const lines: string[] = [];
  lines.push(`共 ${sessions.length} 个 session：`);
  lines.push("");

  for (const s of sessions) {
    const currMark = s.isCurrent ? " ◀ 当前" : "";
    const timeLabel = relTime(s.lastActivityMs);
    lines.push(`  [${s.name}]${currMark}  → ${timeLabel}`);
  }

  if (sessions.length === 0) {
    lines.push("  （无 session）");
  }
  return lines.join("\n");
}
