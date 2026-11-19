/**
 * Saves `data:image/...;base64,...` strings returned by browser tools to
 * <FORGE_HUB_DIR>/devtailor/images/ so a screenshot can be sent with hub_send_file.
 * File names only contain [A-Za-z0-9_-] (plus the extension) and the resolved
 * path is verified to stay inside the images directory. Single image <= 8MB.
 */

import fs from "node:fs";
import path from "node:path";

import { getHubDir } from "../../config.js";

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGES_PER_RESULT = 8;

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export function imagesDir(): string {
  return path.join(getHubDir(), "devtailor", "images");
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
    return { ok: true, path: target };
  } catch (err) {
    return { ok: false, reason: `write failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
