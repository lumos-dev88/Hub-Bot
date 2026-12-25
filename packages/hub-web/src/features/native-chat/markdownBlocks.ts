/**
 * Hub-Bot Native Chat — Incremental Top-Level Markdown Block Splitter (Orca-inspired)
 *
 * Splits streaming Markdown into settled prefix blocks + at most `UNSETTLED_BLOCKS` (2)
 * tail blocks so settled paragraphs/headings/lists/code blocks keep stable string
 * references and are skipped by `React.memo`, eliminating O(N²) re-parsing while streaming.
 *
 * Also repairs unclosed syntax (`**bold`, `` `code ``, `[link](`, unclosed code fences)
 * on the live trailing block via `remend` so streaming prose never flickers.
 */

import remend from "remend";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

export interface MarkdownBlock {
  /** Stable key based on starting offset & block index for settled prefix reuse */
  key: string;
  start: number;
  end: number;
  text: string;
  isCodeFence: boolean;
  closedFence: boolean;
}

export interface MarkdownBlockSplit {
  source: string;
  blocks: readonly MarkdownBlock[];
  whole: boolean;
}

/** The active growing block plus the penultimate block it could still merge with */
export const UNSETTLED_BLOCKS = 2;

const VOID_HTML_RE = /^<(?:br|hr|wbr|img)\b[^>]*>$/i;

const blockParser = unified().use(remarkParse).use(remarkGfm);

interface MdastNodeLike {
  type: string;
  value?: string;
  children?: MdastNodeLike[];
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
}

function reachesAcrossBlocks(node: MdastNodeLike): boolean {
  if (node.type === "definition" || node.type === "footnoteDefinition") {
    return true;
  }
  if (node.type === "html" && typeof node.value === "string") {
    const trimmed = node.value.trim();
    if (trimmed && !VOID_HTML_RE.test(trimmed)) {
      return true;
    }
  }
  return Array.isArray(node.children) && node.children.some(reachesAcrossBlocks);
}

function detectCodeFenceStatus(text: string): { isCodeFence: boolean; closedFence: boolean } {
  const trimmed = text.trimStart();
  const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
  if (!openMatch) {
    return { isCodeFence: false, closedFence: true };
  }
  const fenceChar = openMatch[1]![0]!;
  const fenceLen = openMatch[1]!.length;
  const lines = trimmed.split(/\r?\n/);
  if (lines.length < 2) {
    return { isCodeFence: true, closedFence: false };
  }
  const lastLine = lines[lines.length - 1]!.trim();
  const closeRe = new RegExp(`^${fenceChar === "`" ? "`" : "~"}{${fenceLen},}$`);
  return { isCodeFence: true, closedFence: closeRe.test(lastLine) };
}

function parseRangeToBlocks(source: string, baseOffset: number): { blocks: MarkdownBlock[]; whole: boolean } {
  const slice = baseOffset === 0 ? source : source.slice(baseOffset);
  if (!slice) {
    return { blocks: [], whole: false };
  }

  let root: MdastNodeLike;
  try {
    root = blockParser.parse(slice) as unknown as MdastNodeLike;
  } catch {
    return {
      blocks: [
        {
          key: `whole-${baseOffset}`,
          start: baseOffset,
          end: source.length,
          text: slice,
          ...detectCodeFenceStatus(slice),
        },
      ],
      whole: true,
    };
  }

  const children = root.children ?? [];
  if (children.length === 0) {
    return {
      blocks: [
        {
          key: `raw-${baseOffset}`,
          start: baseOffset,
          end: source.length,
          text: slice,
          ...detectCodeFenceStatus(slice),
        },
      ],
      whole: false,
    };
  }

  if (children.some(reachesAcrossBlocks)) {
    return {
      blocks: [
        {
          key: `whole-0`,
          start: 0,
          end: source.length,
          text: source,
          ...detectCodeFenceStatus(source),
        },
      ],
      whole: true,
    };
  }

  const result: MarkdownBlock[] = [];
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    const rawStart = child.position?.start?.offset;
    const rawEnd = child.position?.end?.offset;
    if (typeof rawStart !== "number" || typeof rawEnd !== "number") {
      return {
        blocks: [
          {
            key: `whole-0`,
            start: 0,
            end: source.length,
            text: source,
            ...detectCodeFenceStatus(source),
          },
        ],
        whole: true,
      };
    }
    const start = baseOffset + rawStart;
    const end = i === children.length - 1 ? source.length : baseOffset + rawEnd;
    const text = source.slice(start, end);
    if (!text) continue;
    const fence = detectCodeFenceStatus(text);
    result.push({
      key: `b-${start}`,
      start,
      end,
      text,
      isCodeFence: fence.isCodeFence,
      closedFence: fence.closedFence,
    });
  }

  return { blocks: result, whole: false };
}

const MAX_RECENT_SPLITS = 24;
const recentSplits: MarkdownBlockSplit[] = [];

function findCachedPrefixSplit(source: string): MarkdownBlockSplit | null {
  let best: MarkdownBlockSplit | null = null;
  for (let i = recentSplits.length - 1; i >= 0; i--) {
    const entry = recentSplits[i]!;
    if (entry.source === source) return entry;
    if (
      !entry.whole &&
      entry.blocks.length > UNSETTLED_BLOCKS &&
      source.length > entry.source.length &&
      source.startsWith(entry.source)
    ) {
      if (!best || entry.source.length > best.source.length) {
        best = entry;
      }
    }
  }
  return best;
}

function rememberSplit(split: MarkdownBlockSplit): void {
  if (!split.source) return;
  const existingIdx = recentSplits.findIndex(
    (item) => item.source === split.source || split.source.startsWith(item.source),
  );
  if (existingIdx >= 0) {
    recentSplits.splice(existingIdx, 1);
  }
  recentSplits.push(split);
  if (recentSplits.length > MAX_RECENT_SPLITS) {
    recentSplits.shift();
  }
}

/**
 * Splits `source` into top-level blocks, reusing settled prefix blocks from `previous`
 * (or the bounded recent-splits cache) whenever `source` strictly grew by appending tokens.
 */
export function splitStreamingMarkdownBlocks(
  source: string,
  previous?: MarkdownBlockSplit | null,
): MarkdownBlockSplit {
  if (!source) {
    return { source: "", blocks: [], whole: false };
  }
  const base = previous ?? findCachedPrefixSplit(source);
  if (base && base.source === source) {
    return base;
  }

  // Incremental fast-path: only re-parse from the unsettled tail window when appending
  if (
    base &&
    !base.whole &&
    base.blocks.length > UNSETTLED_BLOCKS &&
    source.startsWith(base.source)
  ) {
    const settledCount = base.blocks.length - UNSETTLED_BLOCKS;
    const settled = base.blocks.slice(0, settledCount);
    const tailStart = base.blocks[settledCount]!.start;
    const tailParsed = parseRangeToBlocks(source, tailStart);
    if (!tailParsed.whole) {
      const next: MarkdownBlockSplit = {
        source,
        blocks: [...settled, ...tailParsed.blocks],
        whole: false,
      };
      rememberSplit(next);
      return next;
    }
  }

  const parsed = parseRangeToBlocks(source, 0);
  const next: MarkdownBlockSplit = {
    source,
    blocks: parsed.blocks,
    whole: parsed.whole,
  };
  rememberSplit(next);
  return next;
}

/**
 * Repairs incomplete Markdown syntax on the active trailing streaming block using `remend`,
 * leaving settled blocks untouched.
 */
export function repairTrailingStreamingMarkdown(blockText: string): string {
  if (!blockText) return blockText;
  try {
    return remend(blockText, {
      linkMode: "text-only",
      katex: false,
      inlineKatex: false,
    });
  } catch {
    return blockText;
  }
}
