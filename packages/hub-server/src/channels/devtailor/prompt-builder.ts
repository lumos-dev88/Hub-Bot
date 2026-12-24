/**
 * Prompt Builder — turns a review payload (page, intent, marked elements) into
 * the text handed to the agent.
 *
 * Ported verbatim from the DevTailor bridge `src/prompt-builder.ts`: the same
 * sections, the same field order and the same wording, including the optional
 * `## Design Spec` section (enabled design docs, in enable order; the later
 * file takes precedence, a project-own frontend standard wins over the spec).
 * The AI runtime is Claude Code; there is no system prompt or history
 * injection on the bridge side.
 */

export type PromptContentBlock = { type: "text"; text: string };

// ---------------------------------------------------------------------------
// Payload types (mirror of the bridge `src/types.ts` subset used here)
// ---------------------------------------------------------------------------

/** One marked element, as sent by the browser extension. */
export interface ReviewItem {
  index: number;
  selector: string;
  xpath: string;
  outerHTML: string;
  computedStyle: Record<string, string>;
  annotation: string;
  text: string;
  boundingBox: { x: number; y: number; w: number; h: number } | null;
  framework: {
    framework?: string;
    componentName?: string;
    filePath?: string;
  } | null;
}

/**
 * One reference element, picked on a DIFFERENT page than the one being changed. It is context to
 * look at, never a target: the prompt says so explicitly and it is never mixed into `items`.
 */
export interface ReviewReference {
  id: string;
  url: string;
  title: string;
  selector: string;
  note: string;
  styles: Record<string, string>;
  html: string;
  /** Data URL; written to disk by `review-content.ts`, never inlined into the prompt. */
  screenshot?: string;
}

export interface ReviewPayload {
  type: "review";
  payload: {
    pageUrl: string;
    userIntent: string;
    items: ReviewItem[];
    screenshots?: string[];
    screenshot: string | null;
    references?: ReviewReference[];
  };
}

/**
 * What `buildPrompt` accepts at runtime. The extension's JSON is untrusted, so
 * every field is optional here and missing/mistyped fields are skipped instead
 * of throwing; for a well-formed payload the output is byte-identical to the
 * bridge's.
 */
export type ReviewPromptPayload = Partial<ReviewPayload["payload"]>;

// ---------------------------------------------------------------------------
// User prompt — dynamic data, sent with each request
// ---------------------------------------------------------------------------

export interface BuildPromptOptions {
  /** Absolute paths of enabled DESIGN.md files, in enable order (later wins). */
  designDocPaths?: string[];
  /**
   * Saved screenshot path per reference, index-aligned with `usableReferences(payload)`
   * (`null`/missing = no image for that reference).
   */
  referenceImagePaths?: Array<string | null>;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** A reference is usable when it is an object carrying at least one describable field. */
export function isUsableReference(value: unknown): value is Partial<ReviewReference> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return ["url", "selector", "note", "html"].some((key) => typeof ref[key] === "string" && ref[key] !== "")
    || (!!ref.styles && typeof ref.styles === "object");
}

/** The references actually rendered into the prompt, in payload order. */
export function usableReferences(payload: ReviewPromptPayload): Array<Partial<ReviewReference>> {
  const list = Array.isArray(payload.references) ? payload.references : [];
  return list.filter(isUsableReference);
}

export function buildPrompt(payload: ReviewPromptPayload, options: BuildPromptOptions = {}): PromptContentBlock[] {
  const pageUrl = str(payload.pageUrl);
  const userIntent = str(payload.userIntent);
  const items = Array.isArray(payload.items) ? payload.items : [];
  const intent = userIntent || "(No additional description provided)";
  const hasMarks = items.length > 0;

  let text = "";

  text += `## Current Page\nURL: ${pageUrl}\n\n`;
  text += `## User Intent\n${intent}\n\n`;

  if (hasMarks) {
    text += `## Marked Elements (${items.length} total)\n\n`;
    for (const item of items) {
      text += `### ${item?.index} \`${str(item?.selector)}\`\n`;
      if (item?.annotation) {
        text += `- **User annotation**: ${item.annotation}\n`;
      }
      if (item?.framework?.filePath) {
        text += `- **Component file**: ${item.framework.filePath}\n`;
      }
      if (item?.framework?.componentName) {
        text += `- **Component name**: ${item.framework.componentName}\n`;
      }
      if (item?.computedStyle && Object.keys(item.computedStyle).length > 0) {
        const styles = Object.entries(item.computedStyle)
          .filter(([, v]) => v && v !== "none" && v !== "normal" && v !== "0px")
          .map(([k, v]) => `  - ${k}: ${v}`)
          .join("\n");
        if (styles) text += `- **Computed Styles**:\n${styles}\n`;
      }
      if (item?.outerHTML) {
        text += `- **DOM Structure**:\n\`\`\`html\n${item.outerHTML}\n\`\`\`\n`;
      }
      if (item?.boundingBox) {
        const b = item.boundingBox;
        text += `- **Bounding Box**: x=${Math.round(num(b.x))}, y=${Math.round(num(b.y))}, w=${Math.round(num(b.w))}, h=${Math.round(num(b.h))}\n`;
      }
      text += "\n";
    }
  } else {
    text += `## Marked Elements\nNo elements were marked. Use the user's request as the primary context.\n\n`;
  }

  const references = usableReferences(payload);
  if (references.length > 0) {
    text += `## Reference Elements (${references.length} total) — LOOK, DO NOT CHANGE\n`;
    text +=
      "These were picked on OTHER pages as examples of how something should look or behave. " +
      "They are read-only context: do not edit those pages, their files or their selectors, and do not " +
      "treat them as targets. Only the marked elements above (and the user's request) are to be changed.\n\n";
    for (let i = 0; i < references.length; i++) {
      const ref = references[i];
      text += `### Reference ${i + 1} \`${str(ref.selector)}\`\n`;
      if (ref.url) text += `- **Source page**: ${str(ref.url)}\n`;
      if (ref.title) text += `- **Page title**: ${str(ref.title)}\n`;
      if (ref.note) text += `- **User note**: ${str(ref.note)}\n`;
      if (ref.styles && typeof ref.styles === "object") {
        const styles = Object.entries(ref.styles)
          .filter(([, v]) => typeof v === "string" && v && v !== "none" && v !== "normal" && v !== "0px")
          .map(([k, v]) => `  - ${k}: ${v}`)
          .join("\n");
        if (styles) text += `- **Computed Styles**:\n${styles}\n`;
      }
      if (ref.html) text += `- **DOM Structure**:\n\`\`\`html\n${str(ref.html)}\n\`\`\`\n`;
      const image = options.referenceImagePaths?.[i];
      if (image) text += `- **Screenshot**: ${image}\n`;
      text += "\n";
    }
  }

  const designPaths = (options.designDocPaths ?? []).filter((p): p is string => typeof p === "string" && p !== "");
  if (designPaths.length > 0) {
    text += `## Design Spec\n`;
    for (const p of designPaths) text += `- ${p}\n`;
    text +=
      "Read these design spec files before making changes. All style and component changes must follow them. " +
      "If they conflict, the later file takes precedence. Where the spec says nothing, keep the existing style. " +
      "If the project has its own frontend standard (CLAUDE.md, CODE_STANDARD, etc.) that contradicts a spec rule, " +
      "the project standard wins; say which rule you followed.\n\n";
  }

  return [{ type: "text", text }];
}
