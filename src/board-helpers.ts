/**
 * session-injector / board-helpers.ts
 *
 * 从 pi-kanban0 markdown-board.ts 移植的轻量级辅助函数 + 任务元数据读写。
 * 核心原则：只改需要的，不碰原文档其余部分。
 */

import { readFileSync, writeFileSync } from "node:fs";
import type { KanbanDocument, KanbanCard, KanbanColumn } from "./types.js";
import { TaskStatus } from "./types.js";
import type { TaskMeta } from "./types.js";

// ── 内部匹配模式（和 pi-kanban0 一致）──────────────────────

const CARD_PATTERN = /^([-*+]\s+\[)([ xX])(\])(?:[ \t]+(.*))?$/;
const TIME_METADATA_PATTERN = /^@\{(.+)\}$/;
const SIMPLE_LABEL_PATTERN = /^#([^\s#{}]+)$/;
const BRACED_LABEL_PATTERN = /^#\{(.+)\}$/;
const HEADING_PATTERN = /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(?:[^`~]*)$/;

// ── 基础解析（复用 pi-kanban0 逻辑）────────────────────────

interface SourceLine {
  content: string;
  ending: string;
  raw: string;
}

function splitSourceLines(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  for (let index = 0; index < source.length; index++) {
    if (source[index] === "\n") {
      const end = index + 1;
      lines.push({ content: source.slice(start, end - 1), ending: "\n", raw: source.slice(start, end) });
      start = end;
    } else if (source[index] === "\r" && source[index + 1] === "\n") {
      const end = index + 2;
      lines.push({ content: source.slice(start, end - 2), ending: "\r\n", raw: source.slice(start, end) });
      start = end;
    }
  }
  if (start < source.length) {
    lines.push({ content: source.slice(start), ending: "", raw: source.slice(start) });
  }
  return lines;
}

function headingTitle(content: string): string | undefined {
  const m = content.match(HEADING_PATTERN);
  return m?.[1]?.trim();
}

function findHeadings(lines: SourceLine[]): { index: number; title: string }[] {
  const headings: { index: number; title: string }[] = [];
  let inFence: boolean = false;
  for (const { index, content } of lines) {
    if (!inFence) {
      const fence = content.match(FENCE_PATTERN)?.[1];
      if (fence) { inFence = true; continue; }
      const t = headingTitle(content);
      if (t !== undefined) headings.push({ index, title: t });
    }
  }
  return headings;
}

function metadataLine(value: string):
  | { type: "time"; value: string }
  | { type: "label"; value: string }
  | undefined {
  const trimmed = value.trim();
  const time = trimmed.match(TIME_METADATA_PATTERN)?.[1]?.trim();
  if (time) return { type: "time", value: time };
  const label = (trimmed.match(BRACED_LABEL_PATTERN)?.[1] ?? trimmed.match(SIMPLE_LABEL_PATTERN)?.[1])?.trim();
  if (label) return { type: "label", value: label };
  return undefined;
}

// ── 公开 API ───────────────────────────────────────────────

export function findCard(document: KanbanDocument, cardId: string):
  | { card: KanbanCard; column: KanbanColumn; columnIndex: number; cardIndex: number }
  | undefined {
  for (let ci = 0; ci < document.columns.length; ci++) {
    const col = document.columns[ci];
    for (let bi = 0; bi < col.blocks.length; bi++) {
      if (col.blocks[bi].kind === "card" && col.blocks[bi].id === cardId) {
        return { card: col.blocks[bi], column: col, columnIndex: ci, cardIndex: bi };
      }
    }
  }
  return undefined;
}

export function requireCard(document: KanbanDocument, cardTitle: string, inColumn?: string): NonNullable<ReturnType<typeof findCard>> {
  if (!inColumn) {
    for (const col of document.columns) {
      for (const block of col.blocks) {
        if (block.kind === "card" && block.title.includes(cardTitle)) {
          return findCard(document, block.id)!;
        }
      }
    }
    throw new Error(`Card "${cardTitle}" not found`);
  }
  const col = document.columns.find(c => c.title === inColumn);
  if (!col) throw new Error(`Column "${inColumn}" not found`);
  const block = col.blocks.find(b => b.kind === "card" && b.title.includes(cardTitle));
  if (!block) throw new Error(`Card "${cardTitle}" in column "${inColumn}" not found`);
  return findCard(document, block.id)!;
}

// 读卡片的任务元数据
export function readTaskMeta(card: KanbanCard): TaskMeta {
  const text = cardToEditableText(card);
  const meta: TaskMeta = { status: "idle", labels: [], bodyLines: [] };
  const lines = text.split("\n");
  for (const line of lines.slice(1)) {
    // 自定义元数据：@{key=value}（优先于 pi-kanban0 的 time/label）
    const kv = line.trim().match(/^@\{([^}=]+)=([^}]+)\}$/);
    if (kv) {
      (meta as any)[kv[1].trim()] = kv[2].trim();
      continue;
    }
    const parsed = metadataLine(line);
    if (parsed) {
      if (parsed.type === "label") (meta as any).labels.push(parsed.value);
    }
  }
  return meta as TaskMeta;
}

// 写卡片元数据 — CAS 原子：只有当前 status 匹配时才写入
export function setTaskMeta(
  document: KanbanDocument,
  cardId: string,
  updates: Partial<TaskMeta>,
  expectStatus?: TaskStatus | TaskStatus[],
): boolean {
  const found = findCard(document, cardId);
  if (!found) return false;
  if (expectStatus) {
    const current = readTaskMeta(found.card);
    const expected = Array.isArray(expectStatus) ? expectStatus : [expectStatus];
    if (!expected.includes(current.status)) return false; // CAS 失败
  }
  const text = cardToEditableText(found.card).split("\n");
  // 收集现有元数据（保留未在 updates 中的键，如 assignedSession）
  const existing = new Map<string, string>();
  for (const line of text.slice(1)) {
    const kv = line.trim().match(/^@\{([^}=]+)=([^}]+)\}$/);
    if (kv) existing.set(kv[1].trim(), kv[2].trim());
  }
  // 应用 updates 覆盖
  if (updates.status !== undefined) existing.set("status", updates.status);
  if (updates.assignedSession !== undefined) existing.set("assignedSession", updates.assignedSession);
  if (updates.scheduledAt !== undefined) existing.set("scheduled", updates.scheduledAt);
  if (updates.startedAt !== undefined) existing.set("started", updates.startedAt);
  if (updates.updatedAt !== undefined) existing.set("updated", updates.updatedAt);
  if (updates.progress !== undefined) existing.set("progress", String(updates.progress));
  if (updates.note !== undefined) existing.set("note", updates.note);
  if (updates.attempts !== undefined) existing.set("attempts", String(updates.attempts));
  if (updates.via !== undefined) existing.set("via", updates.via);
  // 保留非元数据行（正文、URL）
  const nonMeta = text.slice(1).filter(l => !/^@\{/.test(l.trim()));
  // 同步复选框与 status（status=done → - [x]，其他 → - [ ]），避免元数据与复选框不一致
  let titleLine = text[0];
  if (updates.status !== undefined) {
    if (updates.status === "done") titleLine = titleLine.replace(/^- \[ \]/, "- [x]");
    else titleLine = titleLine.replace(/^- \[x\]/, "- [ ]");
  }
  const kept: string[] = [titleLine];
  // 固定顺序插入元数据（确保格式稳定）
  const order = ["status", "assignedSession", "scheduled", "started", "updated", "progress", "note", "attempts"];
  for (const key of order) {
    const v = existing.get(key);
    if (v !== undefined) kept.push(`@{${key}=${v}}`);
  }
  // 不在固定顺序里的自定义键（如 labels 等）追加
  for (const [k, v] of existing) {
    if (!order.includes(k)) kept.push(`@{${k}=${v}}`);
  }
  kept.push(...nonMeta);

  return updateCardFromEditableText(document, cardId, kept.join("\n"));
}

// 获取卡片正文内容（排除所有 @{...} 和 #label 行）
export function getCardBody(card: KanbanCard): string[] {
  const text = cardToEditableText(card).split("\n");
  return text.filter(l => !l.trim().startsWith("@{") && !l.trim().startsWith("#"));
}

// 设置进度——worker 汇报用
export function setProgress(
  document: KanbanDocument,
  cardId: string,
  progress: number,
  note?: string,
  updatedTs?: string,
): boolean {
  const p = Math.max(0, Math.min(100, progress));
  return setTaskMeta(document, cardId, {
    status: "running",   // 有进度报告时保证状态是 running
    progress: p,
    note,
    updatedAt: updatedTs ?? new Date().toISOString(),
  }, "running");
}

// 完成任务
export function completeCard(
  document: KanbanDocument,
  cardId: string,
  note?: string,
): boolean {
  return setTaskMeta(document, cardId, {
    status: "done",
    progress: 100,
    note: note ?? undefined,
    updatedAt: new Date().toISOString(),
  }, ["running", "paused"]);
}

// 标记失败
export function failCard(
  document: KanbanDocument,
  cardId: string,
  reason: string,
): boolean {
  return setTaskMeta(document, cardId, {
    status: "failed",
    note: `[FAILED] ${reason}`,
    updatedAt: new Date().toISOString(),
  }, ["running", "dispatched"]);
}

// ── 工具函数（最小化移植，不含 pi-kanban0 的全部）──────────

function cardMarker(raw: string): { prefix: string; suffix: string } | undefined {
  const m = raw.match(CARD_PATTERN);
  return m ? { prefix: m[1], suffix: `${m[2]}]${m[3]}` } : undefined;
}

export function cardToEditableText(card: KanbanCard): string {
  return card.raw;
}

function updateCardText(document: KanbanDocument, cardId: string, newText: string): boolean {
  const found = findCard(document, cardId);
  if (!found) return false;
  const firstLine = newText.split("\n")[0] ?? "";
  const marker = cardMarker(firstLine);
  if (!marker) return false;
  const firstNew = firstLine.slice(marker.prefix.length + marker.suffix.length).trim();
  const blocks = [...found.column.blocks];
  const idx = blocks.findIndex(b => b.kind === "card" && b.id === cardId);
  if (idx === -1) return false;
  blocks[idx] = { ...found.card, raw: newText, title: firstNew };
  found.column.blocks = blocks;
  return true;
}

export function updateCardFromEditableText(
  document: KanbanDocument,
  cardId: string,
  newText: string,
): boolean {
  const before = JSON.stringify(document);
  try {
    const ok = updateCardText(document, cardId, newText);
    if (!ok) return false;
    // 简单验证：没有破坏结构就行
    return true;
  } catch {
    // 回滚不在本层做，上层 mutate 会处理
    return false;
  }
}
