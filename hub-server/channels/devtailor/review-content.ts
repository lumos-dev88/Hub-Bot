/**
 * Review content — what is pushed to the agent for one `/review` turn.
 *
 * Ported from the DevTailor bridge `ClaudeChannelHub.dispatchReview`
 * (`src/claude-channel-session.ts`): the notification `content` is the full
 * `buildPrompt` text followed, when the review carries images, by a
 * `## Screenshots` section listing the paths the screenshots were written to
 * (plus `- (skipped) …` lines for images that could not be saved), and the
 * notification `meta` keeps exactly the same keys.
 */

import { randomUUID } from "node:crypto";

import { buildPrompt } from "./prompt-builder.js";
import type { ReviewPromptPayload } from "./prompt-builder.js";
import { saveInboundImages } from "./inbound-images.js";

/** Notification method of the bridge (Claude Code channel notifications). */
export const CHANNEL_NOTIFICATION_METHOD = "notifications/claude/channel";

/** Line appended after the screenshot paths so the agent opens them instead of guessing. */
export const SCREENSHOTS_HINT = "Use the Read tool to view these images.";

export interface BuildReviewContentOptions {
  /** Turn id; the images are written as `<turnId>-<n>.<ext>`. */
  turnId: string;
  /** Directory the screenshots are written to (bridge: `<projectDir>/.devtailor/images`). */
  imagesDir: string;
  /** Absolute paths of enabled DESIGN.md files, in enable order (later wins). */
  designDocPaths?: string[];
  /** Reviewing tab/client id (bridge: `ReviewContext.clientId`). Default: ''. */
  clientId?: string;
}

export interface ReviewContent {
  /** Notification text: prompt + `## Screenshots` list. */
  content: string;
  /** Notification meta: string values, keys restricted to `[A-Za-z0-9_]`. */
  meta: Record<string, string>;
}

/** Same shape as the bridge's `randomUUID().replace(/-/g, '').slice(0, 12)`. */
export function newTurnId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 12);
}

/** Bridge rule: `screenshots` array wins, else the single `screenshot`, else none. */
export function inboundImages(payload: ReviewPromptPayload): unknown[] {
  if (Array.isArray(payload.screenshots)) return payload.screenshots;
  return payload.screenshot ? [payload.screenshot] : [];
}

/** Meta values must be strings; keys are fixed identifiers (letters/digits/underscore). */
export function cleanMeta(meta: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (!/^[A-Za-z0-9_]+$/.test(key)) continue;
    out[key] = String(value);
  }
  return out;
}

export async function buildReviewContent(
  payload: ReviewPromptPayload,
  options: BuildReviewContentOptions,
): Promise<ReviewContent> {
  const images = inboundImages(payload);

  const saved = await saveInboundImages(images, { dir: options.imagesDir, turnId: options.turnId });
  const paths = saved.paths;
  const skipped = saved.notes;

  let content = buildPrompt(payload, { designDocPaths: options.designDocPaths ?? [] })
    .map((block) => block.text)
    .join("\n");
  if (images.length > 0) {
    content += "## Screenshots\n";
    for (const p of paths) content += `- ${p}\n`;
    if (paths.length > 0) content += `${SCREENSHOTS_HINT}\n`;
    for (const note of skipped) content += `- (skipped) ${note}\n`;
    content += "\n";
  }

  const meta = cleanMeta({
    kind: "review",
    turn_id: options.turnId,
    page_url: String(payload.pageUrl || "").slice(0, 500),
    client_id: options.clientId ?? "",
    has_images: paths.length > 0 ? "true" : "false",
    image_count: String(paths.length),
    ...(paths.length > 0 ? { image_paths: paths.join(",") } : {}),
  });

  return { content, meta };
}
