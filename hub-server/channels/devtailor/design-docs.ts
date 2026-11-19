/**
 * Design spec documents (DESIGN.md) — faithful port of the DevTailor Bridge
 * `design-docs.ts` (`_ref/design-docs.ts`) to the Hub, extended with a project
 * dimension.
 *
 * Storage layout
 *   files:    `<dataDir>/design/<project segment>/<uuid>.md`
 *   metadata: settings key `design_docs`, value `{ "<project segment>": DesignDocMeta[] }`
 *
 * Rules kept from the Bridge original (do not relax):
 *   - the id is always server-generated (uuid v4) and is validated against a
 *     strict pattern before it ever reaches the file system, so a client
 *     supplied file name can never become a path — it is a display label only;
 *   - content must be non-empty UTF-8 text, at most 256KB (413
 *     `design_doc_too_large`), at most 10 docs per project (409 `design_doc_limit`);
 *   - docs are enabled on upload, can be enabled/disabled and deleted;
 *   - enabled docs are handed to the agent as absolute paths only, in enable
 *     order (the later doc wins on conflict).
 *
 * What is new vs. the Bridge: the project id. The Bridge had one project per
 * process, so documents lived in `<projectDir>/.devtailor/design/`. The Hub
 * serves several projects from one data directory, so each project gets its
 * own folder (`_` for "no project") and its own metadata list. The project id
 * comes from the request, hence it is normalised into a safe single path
 * segment ({@link designProjectSegment}) before it is used as a folder name.
 *
 * Logging goes through the injected `log` (hub.log → hub.log file); nothing
 * here writes to stdout and nothing here calls `console.*`.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Settings key holding the per-project metadata lists. */
export const DESIGN_DOCS_SETTING_KEY = "design_docs";
/** Maximum size of a single design document (256KB of UTF-8). */
export const MAX_DESIGN_DOC_BYTES = 256 * 1024;
/** Maximum number of design documents per project. */
export const MAX_DESIGN_DOCS = 10;
/** Longest display name kept for an uploaded document. */
export const MAX_DESIGN_DOC_NAME_LENGTH = 120;
/**
 * Document extensions the UI offers (`.md` / `.markdown` / `.txt`). The file on
 * disk is always `<uuid>.md`, so the extension is a display detail only — like
 * the Bridge, any *name* is accepted as long as it is not empty.
 */
export const DESIGN_DOC_EXTENSIONS: readonly string[] = [".md", ".markdown", ".txt"];
/** Folder used for requests that carry no project id. */
export const FALLBACK_PROJECT_SEGMENT = "_";

/** Server-generated id shape; nothing else is ever turned into a path. */
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A project id that can be used as-is as a folder name (no `/`, no `..`, no unicode). */
const PROJECT_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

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

/** Shape of the `design_docs` setting value: project segment → documents. */
export type DesignDocsSettings = Record<string, DesignDocMeta[]>;

export interface DesignDocsOptions {
  /** Root data directory; files go to `<dataDir>/design/...`. */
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

/**
 * Folder name for a project id. Plain ids (`[A-Za-z0-9]` + `[A-Za-z0-9._-]*`,
 * e.g. the Hub's 12-hex project ids) are used verbatim; empty → `_`; anything
 * else (`../../etc`, `a/b`, unicode, `.`) becomes a stable digest, so a hostile
 * project id can neither escape `<dataDir>/design` nor collide with another
 * project.
 */
export function designProjectSegment(projectId: string | null | undefined): string {
  const id = typeof projectId === "string" ? projectId.trim() : "";
  if (!id) return FALLBACK_PROJECT_SEGMENT;
  if (PROJECT_SEGMENT_PATTERN.test(id)) return id;
  return `h-${createHash("sha256").update(id).digest("hex").slice(0, 24)}`;
}

/** Strip control characters, trim and cap the display name (Bridge behaviour). */
function cleanDesignDocName(name: unknown): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = (typeof name === "string" ? name : "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!cleaned) throw new DesignDocsError(400, "invalid_design_doc", "name must be a non-empty string");
  return cleaned.slice(0, MAX_DESIGN_DOC_NAME_LENGTH);
}

/**
 * Per-project DESIGN.md library. Instances are stateless (everything lives in
 * the settings store and on disk), so `projectId` is a method argument rather
 * than constructor state.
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

  /** Folder of one project (always a direct child of `<dataDir>/design`). */
  private dir(projectId: string | null | undefined): string {
    return join(this.root, designProjectSegment(projectId));
  }

  /** Absolute file path of one document; refuses anything but a server uuid. */
  private fileOf(projectId: string | null | undefined, id: unknown): string {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      throw new DesignDocsError(400, "invalid_design_doc_id", "Invalid design doc id");
    }
    const dir = this.dir(projectId);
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
    // A bare array is the pre-project-scoped Bridge format; keep those docs
    // reachable under the fallback project instead of dropping them.
    if (Array.isArray(raw)) {
      const legacy = raw.filter(isDesignDocMeta);
      return legacy.length ? { [FALLBACK_PROJECT_SEGMENT]: legacy } : {};
    }
    if (!raw || typeof raw !== "object") return {};
    const settings: DesignDocsSettings = {};
    for (const [project, docs] of Object.entries(raw as Record<string, unknown>)) {
      if (!Array.isArray(docs)) continue;
      const kept = docs.filter(isDesignDocMeta);
      if (kept.length) settings[project] = kept;
    }
    return settings;
  }

  /** Documents of one project, upload order (ids that are not uuids are dropped). */
  list(projectId = ""): DesignDocMeta[] {
    return this.readAll()[designProjectSegment(projectId)] ?? [];
  }

  private write(projectId: string, docs: DesignDocMeta[]): void {
    const store = this.settings();
    const all = this.readAll();
    const segment = designProjectSegment(projectId);
    if (docs.length) all[segment] = docs;
    else delete all[segment];
    store.setSetting(DESIGN_DOCS_SETTING_KEY, all);
  }

  add(projectId: string, name: unknown, content: unknown): DesignDocMeta {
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
    const docs = this.list(projectId);
    if (docs.length >= MAX_DESIGN_DOCS) {
      throw new DesignDocsError(409, "design_doc_limit", `At most ${MAX_DESIGN_DOCS} design docs are allowed`);
    }
    const id = randomUUID();
    // Create the folder first: the path is then built from the realpath'd root,
    // so later lookups (enabledPaths) resolve to exactly the same file.
    mkdirSync(this.dir(projectId), { recursive: true, mode: 0o700 });
    const file = this.fileOf(projectId, id);
    writeFileSync(file, content, { encoding: "utf8", mode: 0o600 });
    const now = Date.now();
    const meta: DesignDocMeta = { id, name: cleanName, enabled: true, size, updatedAt: now, enabledAt: now };
    this.write(projectId, [...docs, meta]);
    this.log(`[DesignDocs] saved ${id} (project=${designProjectSegment(projectId)}, ${size}B)`);
    return meta;
  }

  toggle(projectId: string, id: unknown, enabled: unknown): DesignDocMeta {
    if (typeof id !== "string") throw new DesignDocsError(400, "invalid_design_doc_id", "Missing id");
    if (typeof enabled !== "boolean") {
      throw new DesignDocsError(400, "invalid_design_doc", "enabled must be a boolean");
    }
    this.fileOf(projectId, id);
    this.settings();
    const docs = this.list(projectId);
    const doc = docs.find((d) => d.id === id);
    if (!doc) throw new DesignDocsError(404, "design_doc_not_found", "Design doc not found");
    // Re-enabling at the end of the list makes the doc the last one merged.
    if (enabled && !doc.enabled) doc.enabledAt = Date.now();
    doc.enabled = enabled;
    this.write(projectId, docs);
    this.log(`[DesignDocs] ${enabled ? "enabled" : "disabled"} ${id} (project=${designProjectSegment(projectId)})`);
    return doc;
  }

  remove(projectId: string, id: unknown): void {
    if (typeof id !== "string") throw new DesignDocsError(400, "invalid_design_doc_id", "Missing id");
    const file = this.fileOf(projectId, id);
    this.settings();
    const docs = this.list(projectId);
    if (!docs.some((d) => d.id === id)) {
      throw new DesignDocsError(404, "design_doc_not_found", "Design doc not found");
    }
    this.write(projectId, docs.filter((d) => d.id !== id));
    try {
      unlinkSync(file);
    } catch (err) {
      // Already gone is fine (the Bridge swallowed this too), but say so: a
      // half-deleted doc is worth a line in the Hub log.
      this.log(`[DesignDocs] unlink ${id} failed: ${(err as Error)?.message || String(err)}`);
    }
    this.log(`[DesignDocs] removed ${id} (project=${designProjectSegment(projectId)})`);
  }

  /** Absolute paths of the project's enabled docs, in enable order (later wins). */
  enabledPaths(projectId = ""): string[] {
    return this.list(projectId)
      .map((d, i) => ({ d, i }))
      .filter(({ d }) => d.enabled)
      .sort((a, b) => (a.d.enabledAt ?? a.d.updatedAt) - (b.d.enabledAt ?? b.d.updatedAt) || a.i - b.i)
      .map(({ d }) => this.fileOf(projectId, d.id))
      .filter((p) => existsSync(p));
  }

  /** What the prompt builder needs: enabled DESIGN.md paths of one project. */
  getEnabledDesignDocPaths(projectId = ""): string[] {
    return this.enabledPaths(projectId);
  }
}
