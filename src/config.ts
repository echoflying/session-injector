/**
 * session-injector / config.ts
 * 工作 session 持久化配置。
 *
 * 文件：~/.pi/agent/session-injector/config.json
 * schema: {}
 * 所有 session 通过文件系统共享，写入原子更新（tmp+rename）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import os from "node:os";

export const CONFIG_FILE_RELATIVE = join("session-injector", "config.json");

export interface SchedulerConfig {
  // 配置字段预留（未来扩展）
}

function defaultConfigPath(): string {
  // 优先用 getAgentDir()（pi 提供），失败则从 PI_SESSION_FILE 或 HOME 推导
  try {
    const { getAgentDir } = require("@earendil-works/pi-coding-agent") as {
      getAgentDir: () => string;
    };
    const agentDir = getAgentDir();
    if (agentDir) return resolve(agentDir, CONFIG_FILE_RELATIVE);
  } catch {
    /* fallthrough */
  }

  // 从 PI_SESSION_FILE 推导：~/.pi/agent/sessions/xxx/...jsonl → ~/.pi/agent
  const sessionFile = process.env.PI_SESSION_FILE;
  if (sessionFile) {
    const sessionRoot = resolve(sessionFile, "..", "..", "..");
    if (sessionRoot.includes(".pi")) return resolve(sessionRoot, CONFIG_FILE_RELATIVE);
  }

  return resolve(os.homedir(), ".pi", "agent", CONFIG_FILE_RELATIVE);
}

/**
 * 读配置文件，不存在则返回空对象。
 */
export function readConfig(path = defaultConfigPath()): SchedulerConfig {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SchedulerConfig;
  } catch {
    return {};
  }
}

/**
 * 原子写配置文件（tmp + rename，防止并发损坏）。
 */
export function writeConfig(config: SchedulerConfig, path = defaultConfigPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = path + ".tmp";
  writeFileSync(tmpPath, JSON.stringify(config, null, 2), "utf8");
  try {
    renameSync(tmpPath, path);
  } catch {
    // 极端情况：目标存在但 rename 失败，直接覆盖
    try {
      writeFileSync(path, JSON.stringify(config, null, 2), "utf8");
    } catch {
      /* best effort */
    }
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* best effort */
    }
  }
}
