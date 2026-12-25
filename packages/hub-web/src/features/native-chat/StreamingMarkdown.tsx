import { memo, useEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import type { ThemedToken } from "shiki/core";
import { Check, Copy, WrapText } from "lucide-react";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { highlightCodeLines, normalizeHighlightLang } from "./codeHighlight";
import {
  repairTrailingStreamingMarkdown,
  splitStreamingMarkdownBlocks,
} from "./markdownBlocks";

const REMARK_PLUGINS = [remarkGfm, remarkCjkFriendly];

function sanitizeHref(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^(https?:|mailto:|\/|#)/i.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function CodeBlock({
  language,
  code,
}: {
  language: string;
  code: string;
}) {
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const [wrapped, setWrapped] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  const [tokenState, setTokenState] = useState<{
    key: string;
    lines: ThemedToken[][];
  } | null>(null);

  const normalizedLang = useMemo(() => normalizeHighlightLang(language), [language]);
  const highlightKey = normalizedLang ? `${normalizedLang}\0${code}` : null;
  const tokens =
    highlightKey && tokenState?.key === highlightKey ? tokenState.lines : null;

  useEffect(() => {
    if (inView || !normalizedLang) return;
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [inView, normalizedLang]);

  useEffect(() => {
    if (!inView || !normalizedLang || !highlightKey) return;
    let cancelled = false;
    void highlightCodeLines(code, normalizedLang).then((lines) => {
      if (!cancelled && lines) {
        setTokenState({ key: highlightKey, lines });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [code, normalizedLang, highlightKey, inView]);

  return (
    <div
      ref={containerRef}
      className="my-3 overflow-hidden rounded-[12px] bg-[#F5F5F7] text-[#1D1D1F]"
    >
      <div className="flex items-center justify-between border-b border-[#E8E8ED] px-3.5 py-1.5 text-[11px] text-[#6E6E73]">
        <span className="font-mono font-medium lowercase">{language || "text"}</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title={wrapped ? "取消自动换行" : "开启自动换行"}
            onClick={() => setWrapped((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition-colors ${
              wrapped
                ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                : "text-[#6E6E73] hover:bg-black/[.05] hover:text-[#1D1D1F]"
            }`}
          >
            <WrapText className="size-3" />
            <span>换行</span>
          </button>
          <button
            type="button"
            title="复制代码"
            onClick={() => {
              if (!code || isCopied) return;
              copyToClipboard(code);
            }}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[#6E6E73] transition-colors hover:bg-black/[.05] hover:text-[#1D1D1F]"
          >
            {isCopied ? (
              <>
                <Check className="size-3 text-[#1D7D38]" />
                <span className="text-[#1D7D38]">已复制</span>
              </>
            ) : (
              <>
                <Copy className="size-3" />
                <span>复制</span>
              </>
            )}
          </button>
        </div>
      </div>
      <pre
        className={`m-0 overflow-x-auto px-4 py-3 font-mono text-[12.5px] leading-[1.6] text-[#1D1D1F] ${
          wrapped ? "whitespace-pre-wrap break-words" : "whitespace-pre"
        }`}
      >
        <code>
          {tokens
            ? tokens.map((line, lineIdx) => (
                <span key={lineIdx}>
                  {line.map((tok, tokIdx) => (
                    <span
                      key={tokIdx}
                      style={{
                        color: tok.color,
                        fontStyle: tok.fontStyle && (tok.fontStyle & 1) ? "italic" : undefined,
                        fontWeight: tok.fontStyle && (tok.fontStyle & 2) ? 600 : undefined,
                      }}
                    >
                      {tok.content}
                    </span>
                  ))}
                  {lineIdx < tokens.length - 1 ? "\n" : null}
                </span>
              ))
            : code}
        </code>
      </pre>
    </div>
  );
}

const MARKDOWN_COMPONENTS: Components = {
  h1: ({ children, ...props }) => (
    <h1
      className="mt-5 mb-2 text-[19px] font-semibold leading-snug text-[#1D1D1F] first:mt-0 last:mb-0"
      {...props}
    >
      {children}
    </h1>
  ),
  h2: ({ children, ...props }) => (
    <h2
      className="mt-5 mb-2 text-[17px] font-semibold leading-snug text-[#1D1D1F] first:mt-0 last:mb-0"
      {...props}
    >
      {children}
    </h2>
  ),
  h3: ({ children, ...props }) => (
    <h3
      className="mt-4 mb-1.5 text-[15.5px] font-semibold leading-snug text-[#1D1D1F] first:mt-0 last:mb-0"
      {...props}
    >
      {children}
    </h3>
  ),
  h4: ({ children, ...props }) => (
    <h4
      className="mt-3.5 mb-1 text-[14.5px] font-semibold leading-snug text-[#1D1D1F] first:mt-0 last:mb-0"
      {...props}
    >
      {children}
    </h4>
  ),
  p: ({ children, ...props }) => (
    <p className="my-2.5 leading-[1.65] text-[#1D1D1F] first:mt-0 last:mb-0" {...props}>
      {children}
    </p>
  ),
  strong: ({ children, ...props }) => (
    <strong className="font-semibold text-[#1D1D1F]" {...props}>
      {children}
    </strong>
  ),
  a: ({ href, children, ...props }) => {
    const safe = sanitizeHref(href);
    if (!safe) {
      return <span className="text-[#1D1D1F]">{children}</span>;
    }
    const isExternal = /^https?:/i.test(safe);
    return (
      <a
        href={safe}
        target={isExternal ? "_blank" : undefined}
        rel={isExternal ? "noopener noreferrer" : undefined}
        className="text-[#0066CC] underline decoration-[#0066CC]/35 underline-offset-[0.22em] transition-colors hover:text-[#0071E3] hover:decoration-[#0071E3]"
        {...props}
      >
        {children}
      </a>
    );
  },
  ul: ({ children, ...props }) => (
    <ul className="my-2.5 list-disc space-y-1 pl-5 leading-[1.6] text-[#1D1D1F] first:mt-0 last:mb-0" {...props}>
      {children}
    </ul>
  ),
  ol: ({ children, ...props }) => (
    <ol className="my-2.5 list-decimal space-y-1 pl-5 leading-[1.6] text-[#1D1D1F] first:mt-0 last:mb-0" {...props}>
      {children}
    </ol>
  ),
  li: ({ children, ...props }) => (
    <li className="pl-0.5 marker:text-[#86868B]" {...props}>
      {children}
    </li>
  ),
  blockquote: ({ children, ...props }) => (
    <blockquote
      className="my-3 border-l-2 border-[#D2D2D7] pl-3.5 text-[#6E6E73] first:mt-0 last:mb-0"
      {...props}
    >
      {children}
    </blockquote>
  ),
  hr: ({ ...props }) => <hr className="my-4 border-t border-[#E8E8ED]" {...props} />,
  table: ({ children, ...props }) => (
    <div className="my-3 max-w-full overflow-x-auto rounded-[10px] border border-[#E8E8ED]">
      <table className="w-max min-w-full border-collapse text-left text-[13px] tabular-nums" {...props}>
        {children}
      </table>
    </div>
  ),
  thead: ({ children, ...props }) => (
    <thead className="bg-[#F5F5F7] text-[#424245]" {...props}>
      {children}
    </thead>
  ),
  th: ({ children, ...props }) => (
    <th className="whitespace-nowrap border-b border-[#E8E8ED] px-3 py-2 font-medium" {...props}>
      {children}
    </th>
  ),
  td: ({ children, ...props }) => (
    <td className="max-w-[320px] border-b border-[#E8E8ED]/80 px-3 py-2 align-top break-words text-[#1D1D1F] last:border-b-0" {...props}>
      {children}
    </td>
  ),
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children, ...props }: ComponentPropsWithoutRef<"code">) => {
    const raw = String(children ?? "");
    const langMatch = /language-([^\s]+)/.exec(className ?? "");
    const isBlock = Boolean(langMatch) || raw.includes("\n");
    if (isBlock) {
      return <CodeBlock language={langMatch?.[1] ?? ""} code={raw.replace(/\n$/, "")} />;
    }
    return (
      <code
        dir="ltr"
        className="native-inline-code font-mono text-[0.88em] leading-none text-[#1D1D1F]"
        {...props}
      >
        {children}
      </code>
    );
  },
};

const MemoizedMarkdownBlock = memo(function MemoizedMarkdownBlock({
  text,
}: {
  text: string;
}) {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
      {text}
    </ReactMarkdown>
  );
});

export interface StreamingMarkdownProps {
  content: string;
  streaming?: boolean;
  compact?: boolean;
  className?: string;
}

export const StreamingMarkdown = memo(function StreamingMarkdown({
  content,
  streaming = false,
  compact = false,
  className,
}: StreamingMarkdownProps) {
  const blocks = useMemo(() => {
    const nextSplit = splitStreamingMarkdownBlocks(content);
    if (!streaming || nextSplit.blocks.length === 0) {
      return nextSplit.blocks;
    }
    const lastIdx = nextSplit.blocks.length - 1;
    const last = nextSplit.blocks[lastIdx]!;
    const repaired = repairTrailingStreamingMarkdown(last.text);
    if (repaired === last.text) {
      return nextSplit.blocks;
    }
    return [
      ...nextSplit.blocks.slice(0, lastIdx),
      { ...last, text: repaired },
    ];
  }, [content, streaming]);

  if (!content.trim()) return null;

  return (
    <div
      className={`native-chat-markdown min-w-0 break-words text-[14.5px] leading-[1.65] text-[#1D1D1F] ${
        compact ? "native-chat-markdown-compact" : ""
      } ${className ?? ""}`}
    >
      {blocks.map((block) => (
        <MemoizedMarkdownBlock key={block.key} text={block.text} />
      ))}
    </div>
  );
});
