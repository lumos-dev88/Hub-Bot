/**
 * Inbound screenshots — writes the review's images (page screenshots sent by
 * the browser extension) into a directory so the agent can open them with its
 * Read tool.
 *
 * Ported from the DevTailor bridge `src/image-store.ts` + the `dispatchReview`
 * image loop of `src/claude-channel-session.ts`:
 *  - file name is `<turnId>-<n>.<ext>` under `<dir>` (the bridge used
 *    `<projectDir>/.devtailor/images`; the caller passes that path as `dir`);
 *  - one image <= 8MB (checked before and after decoding);
 *  - only png/jpeg/webp/gif (data URL mime or bare base64 assumed PNG);
 *  - file name characters are reduced to `[A-Za-z0-9_-]`, so it can never
 *    traverse directories, and the resolved path is verified to stay inside
 *    the directory;
 *  - a rejected image is skipped with a note instead of failing the review.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export type SaveInboundImageResult =
  | { ok: true; path: string; mimeType: string; bytes: number; base64: string }
  | { ok: false; reason: string };

export interface SaveInboundImagesOptions {
  /** Target directory (the bridge uses `<projectDir>/.devtailor/images`). */
  dir: string;
  /** Turn id the images belong to; the file name is `<turnId>-<n>.<ext>`. */
  turnId: string;
}

export interface SaveInboundImagesResult {
  /** Absolute paths of the written files, in input order. */
  paths: string[];
  /** One human-readable line per skipped image (`screenshot <n>: <reason>`). */
  notes: string[];
}

/** Bridge layout: the project's screenshots live in `<projectDir>/.devtailor/images`. */
export function projectImagesDir(projectDir: string): string {
  return join(resolve(projectDir), ".devtailor", "images");
}

/** Accepts `data:image/...;base64,...` or bare base64 (assumed PNG). */
export function parseImageInput(input: unknown): { mimeType: string; base64: string } | null {
  if (typeof input !== "string" || !input) return null;
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(input);
  if (match) return { mimeType: match[1].toLowerCase(), base64: match[2] };
  if (/^[A-Za-z0-9+/=\s]+$/.test(input)) return { mimeType: "image/png", base64: input };
  return null;
}

/** Only `[A-Za-z0-9_-]` survives, so the result can never traverse directories. */
export function safeFileBase(name: string): string {
  return String(name).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "image";
}

/** Writes one image as `<dir>/<baseName>.<ext>`; `<baseName>` is sanitized. */
export async function saveInboundImage(
  dir: string,
  baseName: string,
  input: unknown,
): Promise<SaveInboundImageResult> {
  const parsed = parseImageInput(input);
  if (!parsed) return { ok: false, reason: "not a base64 image" };
  const ext = EXT_BY_MIME[parsed.mimeType];
  if (!ext) return { ok: false, reason: `unsupported image type ${parsed.mimeType}` };
  const base64 = parsed.base64.replace(/\s+/g, "");
  const estimated = Math.floor((base64.length * 3) / 4);
  if (estimated > MAX_IMAGE_BYTES) {
    return { ok: false, reason: `image exceeds ${MAX_IMAGE_BYTES / 1024 / 1024}MB limit` };
  }
  const buffer = Buffer.from(base64, "base64");
  if (buffer.length === 0) return { ok: false, reason: "empty image" };
  if (buffer.length > MAX_IMAGE_BYTES) {
    return { ok: false, reason: `image exceeds ${MAX_IMAGE_BYTES / 1024 / 1024}MB limit` };
  }
  const root = resolve(dir);
  const file = resolve(root, `${safeFileBase(baseName)}.${ext}`);
  if (!file.startsWith(root + sep)) return { ok: false, reason: "invalid file name" };
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(file, buffer);
  } catch (err) {
    return { ok: false, reason: `write failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true, path: file, mimeType: parsed.mimeType, bytes: buffer.length, base64 };
}

/**
 * Saves every inbound screenshot of a review as `<dir>/<turnId>-<n>.<ext>`
 * (`n` starts at 1). A skipped image never aborts the loop: it only adds a
 * note, mirroring the bridge's `screenshot <i>: <reason>` line.
 */
export async function saveInboundImages(
  images: unknown[],
  options: SaveInboundImagesOptions,
): Promise<SaveInboundImagesResult> {
  const paths: string[] = [];
  const notes: string[] = [];
  const list = Array.isArray(images) ? images : [];
  for (let i = 0; i < list.length; i++) {
    const saved = await saveInboundImage(options.dir, `${options.turnId}-${i + 1}`, list[i]);
    if (saved.ok) paths.push(saved.path);
    else notes.push(`screenshot ${i + 1}: ${saved.reason}`);
  }
  return { paths, notes };
}
