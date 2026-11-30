/**
 * session-injector / markdown-parser.ts
 *
 * 从 pi-kanban0 markdown-board.ts 移植的核心解析/序列化（不含 UI 相关）。
 */
import type { KanbanDocument, KanbanColumn, KanbanCard, ColumnBlock, LineEnding } from "./types.js";

const CARD_PATTERN = /^([-*+]\s+\[)([ xX])(\])(?:[ \t]+(.*))?$/;
const HEADING_PATTERN = /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(?:[^`~]*)$/;

interface SourceLine {
  content: string;
  ending: string;
  raw: string;
}

function splitSourceLines(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;

  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char !== "\n" && char !== "\r") continue;

    let ending = char;
    if (char === "\r" && source[index + 1] === "\n") {
      ending = "\r\n";
      index += 1;
    }

    const end = index + 1;
    const contentEnd = end - ending.length;
    lines.push({
      content: source.slice(start, contentEnd),
      ending,
      raw: source.slice(start, end),
    });
    start = end;
  }

  if (start < source.length) {
    lines.push({ content: source.slice(start), ending: "", raw: source.slice(start) });
  }

  return lines;
}

function detectLineEnding(lines: SourceLine[]): LineEnding {
  const first = lines.find((line) => line.ending.length > 0)?.ending;
  if (first === "\r\n" || first === "\r") return first;
  return "\n";
}

function headingTitle(content: string): string | undefined {
  const match = content.match(HEADING_PATTERN);
  const title = match?.[1]?.trim();
  return title || undefined;
}

function findHeadings(lines: SourceLine[]): { index: number; title: string }[] {
  const headings: { index: number; title: string }[] = [];
  let activeFence: { marker: "`" | "~"; length: number } | undefined;
  for (let index = 0; index < lines.length; index++) {
    const content = lines[index]?.content ?? "";
    const fence = content.match(FENCE_PATTERN)?.[1];
    if (fence) {
      const marker = fence[0] as "`" | "~";
      if (!activeFence) activeFence = { marker, length: fence.length };
      else if (activeFence.marker === marker && fence.length >= activeFence.length) activeFence = undefined;
      continue;
    }
    if (activeFence) continue;
    const title = headingTitle(content);
    if (title) headings.push({ index, title });
  }
  return headings;
}

function rawBlock(raw: string): RawBlock {
  return { kind: "raw", raw };
}

function cardFromRaw(raw: string, id: string): KanbanCard {
  const firstLine = splitSourceLines(raw)[0]?.content ?? raw;
  const match = firstLine.match(CARD_PATTERN);
  return {
    kind: "card",
    id,
    raw,
    title: match?.[4]?.trim() ?? "",
    checked: (match?.[2] ?? "") === "x" || (match?.[2] ?? "") === "X",
  };
}

function parseColumnBlocks(lines: SourceLine[], columnIndex: number): ColumnBlock[] {
  const blocks: ColumnBlock[] = [];
  let pending: string[] = [];
  let cardCount = 0;

  const flush = (): void => {
    if (pending.length > 0) {
      const raw = pending.map((l) => l.raw).join("");
      blocks.push(rawBlock(raw));
      pending = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.content.trim();
    if (trimmed.length === 0) {
      pending.push(line);
      continue;
    }
    const marker = line.content.match(CARD_PATTERN);
    if (marker) {
      flush();
      const raw = line.raw;
      const id = `card-${columnIndex}-${cardCount}`;
      cardCount += 1;
      blocks.push(cardFromRaw(raw, id));
      continue;
    }
    const last = blocks[blocks.length - 1];
    if (last?.kind === "card") {
      last.raw += line.raw;
      const firstLine = splitSourceLines(last.raw)[0]?.content ?? last.raw;
      const m = firstLine.match(CARD_PATTERN);
      last.title = m?.[4]?.trim() ?? last.title;
    } else {
      pending.push(line);
    }
  }
  flush();
  return blocks;
}

export function parseKanbanMarkdown(source: string): KanbanDocument {
  const lines = splitSourceLines(source);
  const eol = detectLineEnding(lines);
  const headings = findHeadings(lines);

  // 列头：## Title
  const columns: KanbanColumn[] = headings.map((h, index) => ({
    id: `column-${index}`,
    title: h.title,
    headingRaw: lines[h.index]?.raw ?? `## ${h.title}\n`,
    blocks: [],
  }));

  // 分配段落给列
  for (let i = 0; i < headings.length; i++) {
    const start = headings[i].index + 1;
    const end = i + 1 < headings.length ? headings[i + 1].index : lines.length;
    const sectionLines = lines.slice(start, end);
    columns[i]!.blocks = parseColumnBlocks(sectionLines, i);
  }

  return { prefix: lines.slice(0, headings[0]?.index ?? 0).map((l) => l.raw).join(""), columns, eol };
}

export function serializeKanbanMarkdown(document: KanbanDocument): string {
  const parts: string[] = [];
  if (document.prefix) parts.push(document.prefix);
  for (const column of document.columns) {
    parts.push(column.headingRaw);
    for (const block of column.blocks) {
      if (block.kind === "raw") {
        if (block.raw) parts.push(block.raw);
      } else {
        parts.push(block.raw);
      }
    }
  }
  return parts.join("");
}
