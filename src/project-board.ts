/**
 * session-injector / project-board.ts
 * 看板文件路径解析（从 pi-kanban0 移植）。
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import os from "node:os";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const PROJECT_BOARD_RELATIVE_PATH = join(".pi", "task-board.md");
export const GLOBAL_BOARD_RELATIVE_PATH = join("session-injector", "task-board.md");

export type BoardScope = "project" | "global";

export interface ScopedBoardLocation {
  path: string;
  created: boolean;
  scope: BoardScope;
}

export function globalBoardPath(agentDir?: string): string {
  // 优先用 agentDir 参数或 getAgentDir()；失败时从 PI_SESSION_FILE 推导
  if (agentDir) return resolve(agentDir, GLOBAL_BOARD_RELATIVE_PATH);
  try {
    const { getAgentDir } = require("@earendil-works/pi-coding-agent") as { getAgentDir: () => string };
    const dir = getAgentDir();
    if (dir) return resolve(dir, GLOBAL_BOARD_RELATIVE_PATH);
  } catch {
    /* fallthrough */
  }

  // 从 PI_SESSION_FILE 推导：~/.pi/agent/sessions/xxx/...jsonl → ~/.pi/agent
  const sessionFile = process.env.PI_SESSION_FILE;
  if (sessionFile) {
    const sessionRoot = resolve(sessionFile, "..", "..", "..");
    if (sessionRoot.includes(".pi")) return resolve(sessionRoot, GLOBAL_BOARD_RELATIVE_PATH);
  }

  return resolve(os.homedir(), ".pi", "agent", GLOBAL_BOARD_RELATIVE_PATH);
}

export function projectBoardPath(cwd: string): string {
  return resolve(cwd, PROJECT_BOARD_RELATIVE_PATH);
}

function ensureBoardAt(path: string): ScopedBoardLocation {
  mkdirSync(dirname(path), { recursive: true });
  const DEFAULT = [
    "# Task Board\n",
    "\n",
    "## Todo\n",
    "\n",
    "- [ ] Example download task\n",
    "    @{scheduled=now}\n",
    "    https://example.com/large-file.tar.gz\n",
    "\n",
    "## Running\n",
    "\n",
    "## Done\n",
    "\n",
  ].join("");
  const created = !existsSync(path);
  if (!created) return { path, created, scope: path.includes(".pi/task-board.md") ? "project" : "global" };
  writeFileSync(path, DEFAULT, "utf8");
  return { path, created: true, scope: path.includes(".pi/task-board.md") ? "project" : "global" };
}

export function ensureGlobalBoard(): void {
  ensureBoardAt(globalBoardPath());
}

export function findExistingBoard(cwd: string, agentDir?: string): ScopedBoardLocation | undefined {
  const globalP = globalBoardPath(agentDir);
  if (existsSync(globalP)) return { path: globalP, created: false, scope: "global" };
  const projectP = projectBoardPath(cwd);
  if (existsSync(projectP)) return { path: projectP, created: false, scope: "project" };
  return undefined;
}

export function chooseBoardLocation(ctx: ExtensionContext): Promise<ScopedBoardLocation> {
  const globalP = globalBoardPath();
  if (existsSync(globalP)) return Promise.resolve({ path: globalP, created: false, scope: "global" });
  return Promise.resolve(ensureBoardAt(globalP));
}
