import type { HighlighterCore, LanguageInput, ThemedToken } from "shiki/core";

export type SupportedHighlightLang =
  | "javascript"
  | "typescript"
  | "tsx"
  | "jsx"
  | "json"
  | "jsonc"
  | "shellscript"
  | "python"
  | "go"
  | "rust"
  | "css"
  | "scss"
  | "html"
  | "xml"
  | "sql"
  | "yaml"
  | "markdown"
  | "diff"
  | "dockerfile"
  | "toml"
  | "c"
  | "cpp"
  | "java"
  | "swift";

const LANG_ALIASES: Record<string, SupportedHighlightLang> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  tsx: "tsx",
  jsx: "jsx",
  json: "json",
  jsonc: "jsonc",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  shell: "shellscript",
  shellscript: "shellscript",
  py: "python",
  python: "python",
  go: "go",
  golang: "go",
  rs: "rust",
  rust: "rust",
  css: "css",
  scss: "scss",
  html: "html",
  xml: "xml",
  sql: "sql",
  yaml: "yaml",
  yml: "yaml",
  md: "markdown",
  markdown: "markdown",
  diff: "diff",
  patch: "diff",
  docker: "dockerfile",
  dockerfile: "dockerfile",
  toml: "toml",
  c: "c",
  cpp: "cpp",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  java: "java",
  swift: "swift",
};

/**
 * Curated on-demand grammar loaders for the 24 most common dev languages.
 * Avoids pulling all 200+ Shiki bundled languages into `dist/assets/`.
 */
const LANG_LOADERS: Record<
  SupportedHighlightLang,
  () => Promise<{ default: LanguageInput }>
> = {
  javascript: () => import("shiki/dist/langs/javascript.mjs"),
  typescript: () => import("shiki/dist/langs/typescript.mjs"),
  tsx: () => import("shiki/dist/langs/tsx.mjs"),
  jsx: () => import("shiki/dist/langs/jsx.mjs"),
  json: () => import("shiki/dist/langs/json.mjs"),
  jsonc: () => import("shiki/dist/langs/jsonc.mjs"),
  shellscript: () => import("shiki/dist/langs/shellscript.mjs"),
  python: () => import("shiki/dist/langs/python.mjs"),
  go: () => import("shiki/dist/langs/go.mjs"),
  rust: () => import("shiki/dist/langs/rust.mjs"),
  css: () => import("shiki/dist/langs/css.mjs"),
  scss: () => import("shiki/dist/langs/scss.mjs"),
  html: () => import("shiki/dist/langs/html.mjs"),
  xml: () => import("shiki/dist/langs/xml.mjs"),
  sql: () => import("shiki/dist/langs/sql.mjs"),
  yaml: () => import("shiki/dist/langs/yaml.mjs"),
  markdown: () => import("shiki/dist/langs/markdown.mjs"),
  diff: () => import("shiki/dist/langs/diff.mjs"),
  dockerfile: () => import("shiki/dist/langs/dockerfile.mjs"),
  toml: () => import("shiki/dist/langs/toml.mjs"),
  c: () => import("shiki/dist/langs/c.mjs"),
  cpp: () => import("shiki/dist/langs/cpp.mjs"),
  java: () => import("shiki/dist/langs/java.mjs"),
  swift: () => import("shiki/dist/langs/swift.mjs"),
};

export function normalizeHighlightLang(raw?: string): SupportedHighlightLang | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase().replace(/^language-/, "");
  if (!cleaned) return null;
  return LANG_ALIASES[cleaned] ?? null;
}

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Set<SupportedHighlightLang>();
const loadingLangs = new Map<SupportedHighlightLang, Promise<void>>();

const MAX_TOKEN_CACHE = 64;
const tokenCache = new Map<string, ThemedToken[][]>();

function getCacheKey(lang: string, code: string): string {
  return `${lang}\0${code}`;
}

async function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
      import("shiki/dist/themes/github-light.mjs"),
    ]).then(([core, jsEngine, githubLight]) =>
      core.createHighlighterCore({
        themes: [githubLight.default],
        langs: [],
        engine: jsEngine.createJavaScriptRegexEngine(),
      }),
    );
  }
  return highlighterPromise;
}

async function ensureLanguageLoaded(
  highlighter: HighlighterCore,
  lang: SupportedHighlightLang,
): Promise<boolean> {
  if (loadedLangs.has(lang)) return true;

  let pending = loadingLangs.get(lang);
  if (!pending) {
    const loader = LANG_LOADERS[lang];
    pending = loader()
      .then((mod) => highlighter.loadLanguage(mod.default))
      .then(() => {
        loadedLangs.add(lang);
      })
      .finally(() => {
        loadingLangs.delete(lang);
      });
    loadingLangs.set(lang, pending);
  }
  await pending;
  return loadedLangs.has(lang);
}

/**
 * Highlights a code snippet into Shiki token lines using the pure-JS regex engine
 * and curated lazy-loaded grammars. Returns `null` when language is unsupported or too large.
 */
export async function highlightCodeLines(
  code: string,
  rawLanguage?: string,
): Promise<ThemedToken[][] | null> {
  if (!code || code.length > 40_000) return null;
  const lang = normalizeHighlightLang(rawLanguage);
  if (!lang) return null;

  const key = getCacheKey(lang, code);
  const cached = tokenCache.get(key);
  if (cached) {
    tokenCache.delete(key);
    tokenCache.set(key, cached);
    return cached;
  }

  try {
    const highlighter = await getHighlighter();
    const ok = await ensureLanguageLoaded(highlighter, lang);
    if (!ok) return null;

    const result = highlighter.codeToTokens(code, {
      lang,
      theme: "github-light",
    });

    if (tokenCache.size >= MAX_TOKEN_CACHE) {
      const oldest = tokenCache.keys().next().value;
      if (oldest !== undefined) tokenCache.delete(oldest);
    }
    tokenCache.set(key, result.tokens);
    return result.tokens;
  } catch {
    return null;
  }
}
