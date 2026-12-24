/**
 * Saves `data:image/...;base64,...` strings returned by browser tools to
 * <HUB_DIR>/devtailor/images/ so a screenshot can be sent or inspected locally.
 * File names only contain [A-Za-z0-9_-] (plus the extension) and the resolved
 * path is verified to stay inside the images directory. Single image <= 8MB.
 */

import fs from "node:fs";
import path from "node:path";

import { resolveHubDir } from "../../core/env.js";

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGES_PER_RESULT = 8;
export const MAX_STORED_IMAGES = 200;
export const IMAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export function imagesDir(): string {
  return path.join(resolveHubDir(), "devtailor", "images");
}

export type SaveImageResult = { ok: true; path: string } | { ok: false; reason: string };

let counter = 0;

export function saveDataImage(dataUrl: string, dir: string = imagesDir()): SaveImageResult {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]*)$/i.exec(dataUrl);
  if (!m) return { ok: false, reason: "not a base64 image data URL" };
  const ext = EXT_BY_MIME[m[1].toLowerCase()];
  if (!ext) return { ok: false, reason: `unsupported image type ${m[1]}` };
  const b64 = m[2].replace(/\s/g, "");
  // Cheap size bound before decoding.
  if (Math.floor((b64.length * 3) / 4) > MAX_IMAGE_BYTES) return { ok: false, reason: "image larger than 8MB" };
  const buf = Buffer.from(b64, "base64");
  if (buf.length === 0) return { ok: false, reason: "empty image" };
  if (buf.length > MAX_IMAGE_BYTES) return { ok: false, reason: "image larger than 8MB" };
  const name = `shot-${Date.now()}-${++counter}.${ext}`;
  if (!/^[A-Za-z0-9_-]+\.[a-z]+$/.test(name)) return { ok: false, reason: "bad file name" };
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const root = fs.realpathSync(dir);
    const target = path.resolve(root, name);
    if (path.dirname(target) !== root) return { ok: false, reason: "path escapes images dir" };
    fs.writeFileSync(target, buf, { mode: 0o600 });
    pruneOldImages(root);
    return { ok: true, path: target };
  } catch (err) {
    return { ok: false, reason: `write failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Best-effort cleanup of old `shot-*` files in the images directory so screenshots
 * never accumulate unboundedly. Never throws.
 */
export function pruneOldImages(
  dir: string = imagesDir(),
  opts: { maxFiles?: number; maxAgeMs?: number; now?: number } = {},
): number {
  const maxFiles = opts.maxFiles ?? MAX_STORED_IMAGES;
  const maxAgeMs = opts.maxAgeMs ?? IMAGE_TTL_MS;
  const now = opts.now ?? Date.now();
  let removed = 0;
  try {
    const entries: Array<{ fullPath: string; mtimeMs: number }> = [];
    for (const name of fs.readdirSync(dir)) {
      if (!/^shot-[A-Za-z0-9_-]+\.[a-z]+$/.test(name)) continue;
      const fullPath = path.join(dir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        if (now - stat.mtimeMs > maxAgeMs) {
          fs.unlinkSync(fullPath);
          removed++;
        } else {
          entries.push({ fullPath, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // ignore races on individual files
      }
    }
    if (entries.length > maxFiles) {
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = entries.length - maxFiles;
      for (let i = 0; i < excess; i++) {
        try {
          fs.unlinkSync(entries[i]!.fullPath);
          removed++;
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore missing dir or permission issues
  }
  return removed;
}
