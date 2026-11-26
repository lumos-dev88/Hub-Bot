/**
 * Design spec documents (DESIGN.md) — faithful port of the DevTailor Bridge
 * `design-docs.ts` (`_ref/design-docs.ts`) to the Hub. There is one global
 * library; the retired project dimension is gone.
 *
 * Storage layout
 *   files:    `<dataDir>/design/_/<uuid>.md`
 *   metadata: settings key `design_docs`, value `{ "_": DesignDocMeta[] }`
 *
 * Rules kept from the Bridge original (do not relax):
 *   - the id is always server-generated (uuid v4) and is validated against a
 *     strict pattern before it ever reaches the file system, so a client
 *     supplied file name can never become a path — it is a display label only;
 *   - content must be non-empty UTF-8 text, at most 256KB (413
 *     `design_doc_too_large`), at most 10 docs total (409 `design_doc_limit`);
 *   - docs are enabled on upload, can be enabled/disabled and deleted;
 *   - enabled docs are handed to the agent as absolute paths only, in enable
 *     order (the later doc wins on conflict).
 *
 * The Bridge had one project per process, so documents lived in
 * `<projectDir>/.devtailor/design/`. The Hub serves several projects from one
 * data directory; after the project dimension was removed everything lives in
 * the single `_` folder ({@link designProjectSegment}).
 *
 * Logging goes through the injected `log` (hub.log → hub.log file); nothing
 * here writes to stdout and nothing here calls `console.*`.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Settings key holding the metadata list. */
export const DESIGN_DOCS_SETTING_KEY = "design_docs";
/** Maximum size of a single design document (256KB of UTF-8). */
export const MAX_DESIGN_DOC_BYTES = 256 * 1024;
/** Maximum number of design documents. */
export const MAX_DESIGN_DOCS = 10;
/** Longest display name kept for an uploaded document. */
export const MAX_DESIGN_DOC_NAME_LENGTH = 120;
/**
 * Document extensions the UI offers (`.md` / `.markdown` / `.txt`). The file on
 * disk is always `<uuid>.md`, so the extension is a display detail only — like
 * the Bridge, any *name* is accepted as long as it is not empty.
 */
export const DESIGN_DOC_EXTENSIONS: readonly string[] = [".md", ".markdown", ".txt"];
/** The one and only folder under `<dataDir>/design`. */
export const FALLBACK_PROJECT_SEGMENT = "_";

/** Server-generated id shape; nothing else is ever turned into a path. */
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface DesignDocMeta {
  id: string;
  /** Display label only (the client file name). Never used as a path. */
  name: string;
  enabled: boolean;
  /** UTF-8 byte length of the stored content. */
  size: number;
  updatedAt: number;
  /** When the doc was last enabled; defines the merge order (later wins). */
  enabledAt?: number;
}

/** Settings persistence this module needs; `SessionStore` satisfies it as-is. */
export interface DesignDocsSettingsStore {
  getSetting<T = unknown>(key: string): T | null;
  setSetting(key: string, value: unknown): void;
}

/** Shape of the `design_docs` setting value. */
export type DesignDocsSettings = Record<string, DesignDocMeta[]>;

export interface DesignDocsOptions {
  /** Root data directory; files go to `<dataDir>/design/_/...`. */
  dataDir: string;
  /** Settings store (`SessionStore`). Missing → 503 `store_unavailable`. */
  store?: DesignDocsSettingsStore | null;
  /** Injected logger (hub.log). Default: drop the line. */
  log?: (msg: string) => void;
}

/** Route-level error: `status` / `code` / `message` match the Bridge original. */
export class DesignDocsError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = "DesignDocsError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** True for a document entry we are willing to keep (the id must be a uuid). */
function isDesignDocMeta(value: unknown): value is DesignDocMeta {
  const meta = value as Partial<DesignDocMeta> | null | undefined;
  return !!meta && typeof meta.id === "string" && ID_PATTERN.test(meta.id);
}

/** The single folder under `<dataDir>/design`; the argument is accepted for call-site compatibility. */
export function designProjectSegment(_projectId?: string | null | undefined): string {
  return FALLBACK_PROJECT_SEGMENT;
}

/** Strip control characters, trim and cap the display name (Bridge behaviour). */
function cleanDesignDocName(name: unknown): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = (typeof name === "string" ? name : "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!cleaned) throw new DesignDocsError(400, "invalid_design_doc", "name must be a non-empty string");
  return cleaned.slice(0, MAX_DESIGN_DOC_NAME_LENGTH);
}

/**
 * The global DESIGN.md library. Instances are stateless (everything lives in
 * the settings store and on disk).
 */
export class DesignDocs {
  private readonly dataDir: string;
  private readonly store: DesignDocsSettingsStore | null;
  private readonly log: (msg: string) => void;

  constructor(opts: DesignDocsOptions) {
    this.dataDir = resolve(opts.dataDir);
    this.store = opts.store ?? null;
    this.log = opts.log ?? (() => {});
  }

  /** `<dataDir>/design`, realpath'd once it exists (like the Bridge's projectDir). */
  private get root(): string {
    let root = this.dataDir;
    try {
      root = realpathSync(root);
    } catch {
      /* not created yet: keep the resolved path */
    }
    return join(root, "design");
  }

  /** The one folder of the global library (always a direct child of `<dataDir>/design`). */
  private get dir(): string {
    return join(this.root, FALLBACK_PROJECT_SEGMENT);
  }

  /** Absolute file path of one document; refuses anything but a server uuid. */
  private fileOf(id: unknown): string {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      throw new DesignDocsError(400, "invalid_design_doc_id", "Invalid design doc id");
    }
    const dir = this.dir;
    const file = resolve(dir, `${id}.md`);
    // Belt and braces: the pattern already excludes separators, this catches
    // any future mistake before anything is written or unlinked.
    if (dirname(file) !== dir) {
      throw new DesignDocsError(400, "invalid_design_doc_id", "Invalid design doc id");
    }
    return file;
  }

  private settings(): DesignDocsSettingsStore {
    if (!this.store) {
      throw new DesignDocsError(503, "store_unavailable", "Design docs need a bridge data directory");
    }
    return this.store;
  }

  /** Whole setting value, tolerant to anything a previous version left behind. */
  private readAll(): DesignDocsSettings {
    const raw = this.store?.getSetting<unknown>(DESIGN_DOCS_SETTING_KEY);
    // A bare array is the pre-project-scoped Bridge format; keep those docs.
    if (Array.isArray(raw)) {
      const legacy = raw.filter(isDesignDocMeta);
      return legacy.length ? { [FALLBACK_PROJECT_SEGMENT]: legacy } : {};
    }
    if (!raw || typeof raw !== "object") return {};
    const settings: DesignDocsSettings = {};
    for (const [segment, docs] of Object.entries(raw as Record<string, unknown>)) {
      if (!Array.isArray(docs)) continue;
      const kept = docs.filter(isDesignDocMeta);
      if (kept.length) settings[segment] = kept;
    }
    return settings;
  }

  /** Documents of the global library, upload order (ids that are not uuids are dropped). */
  list(): DesignDocMeta[] {
    return this.readAll()[FALLBACK_PROJECT_SEGMENT] ?? [];
  }

  private write(docs: DesignDocMeta[]): void {
    const store = this.settings();
    const all = this.readAll();
    if (docs.length) all[FALLBACK_PROJECT_SEGMENT] = docs;
    else delete all[FALLBACK_PROJECT_SEGMENT];
    store.setSetting(DESIGN_DOCS_SETTING_KEY, all);
  }

  add(name: unknown, content: unknown): DesignDocMeta {
    this.settings();
    if (typeof content !== "string" || !content.trim()) {
      throw new DesignDocsError(400, "invalid_design_doc", "content must be a non-empty string");
    }
    // U+FFFD means the bytes were not valid UTF-8, NUL cannot travel through text.
    if (content.includes("\0") || content.includes("\uFFFD")) {
      throw new DesignDocsError(400, "invalid_design_doc", "content must be UTF-8 text");
    }
    const size = Buffer.byteLength(content, "utf8");
    if (size > MAX_DESIGN_DOC_BYTES) {
      throw new DesignDocsError(
        413,
        "design_doc_too_large",
        `Design doc exceeds ${MAX_DESIGN_DOC_BYTES / 1024}KB`,
      );
    }
    const cleanName = cleanDesignDocName(name);
    const docs = this.list();
    if (docs.length >= MAX_DESIGN_DOCS) {
      throw new DesignDocsError(409, "design_doc_limit", `At most ${MAX_DESIGN_DOCS} design docs are allowed`);
    }
    const id = randomUUID();
    // Create the folder first: the path is then built from the realpath'd root,
    // so later lookups (enabledPaths) resolve to exactly the same file.
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = this.fileOf(id);
    writeFileSync(file, content, { encoding: "utf8", mode: 0o600 });
    const now = Date.now();
    const meta: DesignDocMeta = { id, name: cleanName, enabled: true, size, updatedAt: now, enabledAt: now };
    this.write([...docs, meta]);
    this.log(`[DesignDocs] saved ${id} (${size}B)`);
    return meta;
  }

  toggle(id: unknown, enabled: unknown): DesignDocMeta {
    if (typeof id !== "string") throw new DesignDocsError(400, "invalid_design_doc_id", "Missing id");
    if (typeof enabled !== "boolean") {
      throw new DesignDocsError(400, "invalid_design_doc", "enabled must be a boolean");
    }
    this.fileOf(id);
    this.settings();
    const docs = this.list();
    const doc = docs.find((d) => d.id === id);
    if (!doc) throw new DesignDocsError(404, "design_doc_not_found", "Design doc not found");
    // Re-enabling at the end of the list makes the doc the last one merged.
    if (enabled && !doc.enabled) doc.enabledAt = Date.now();
    doc.enabled = enabled;
    this.write(docs);
    this.log(`[DesignDocs] ${enabled ? "enabled" : "disabled"} ${id}`);
    return doc;
  }

  remove(id: unknown): void {
    if (typeof id !== "string") throw new DesignDocsError(400, "invalid_design_doc_id", "Missing id");
    const file = this.fileOf(id);
    this.settings();
    const docs = this.list();
    if (!docs.some((d) => d.id === id)) {
      throw new DesignDocsError(404, "design_doc_not_found", "Design doc not found");
    }
    this.write(docs.filter((d) => d.id !== id));
    try {
      unlinkSync(file);
    } catch (err) {
      // Already gone is fine (the Bridge swallowed this too), but say so: a
      // half-deleted doc is worth a line in the Hub log.
      this.log(`[DesignDocs] unlink ${id} failed: ${(err as Error)?.message || String(err)}`);
    }
    this.log(`[DesignDocs] removed ${id}`);
  }

  /** Absolute paths of the enabled docs, in enable order (later wins). */
  enabledPaths(): string[] {
    return this.list()
      .map((d, i) => ({ d, i }))
      .filter(({ d }) => d.enabled)
      .sort((a, b) => (a.d.enabledAt ?? a.d.updatedAt) - (b.d.enabledAt ?? b.d.updatedAt) || a.i - b.i)
      .map(({ d }) => this.fileOf(d.id))
      .filter((p) => existsSync(p));
  }

  /** What the prompt builder needs: enabled DESIGN.md paths of the global library. */
  getEnabledDesignDocPaths(): string[] {
    return this.enabledPaths();
  }
}