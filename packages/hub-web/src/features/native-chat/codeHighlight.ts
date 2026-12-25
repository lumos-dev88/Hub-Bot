import type { HighlighterCore, ThemedToken } from "shiki/core";
import type { BundledLanguage } from "shiki/langs";

const LANG_ALIASES: Record<string, BundledLanguage> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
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
  javascript: "javascript",
  typescript: "typescript",
};

export function normalizeHighlightLang(raw?: string): BundledLanguage | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase().replace(/^language-/, "");
  if (!cleaned) return null;
  return LANG_ALIASES[cleaned] ?? null;
}

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Set<BundledLanguage>();
const loadingLangs = new Map<BundledLanguage, Promise<void>>();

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
      import("shiki/themes"),
    ]).then(async ([core, jsEngine, themes]) => {
      const githubLight = await themes.bundledThemes["github-light"]();
      return core.createHighlighterCore({
        themes: [githubLight.default],
        langs: [],
        engine: jsEngine.createJavaScriptRegexEngine(),
      });
    });
  }
  return highlighterPromise;
}

async function ensureLanguageLoaded(
  highlighter: HighlighterCore,
  lang: BundledLanguage,
): Promise<boolean> {
  if (loadedLangs.has(lang)) return true;

  let pending = loadingLangs.get(lang);
  if (!pending) {
    pending = import("shiki/langs")
      .then((langs) => {
        const loader = langs.bundledLanguages[lang];
        if (!loader) return;
        return loader().then((mod) => highlighter.loadLanguage(mod.default));
      })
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
 * and lazy-loaded grammars. Returns `null` when language is unsupported or too large.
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
