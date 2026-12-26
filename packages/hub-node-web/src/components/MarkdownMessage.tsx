import { Fragment, useState } from "react";
import { Check, Copy } from "lucide-react";

interface TextBlock {
  kind: "text";
  content: string;
}

interface CodeBlock {
  kind: "code";
  lang: string;
  content: string;
}

type Block = TextBlock | CodeBlock;

function splitBlocks(source: string): Block[] {
  const blocks: Block[] = [];
  const lines = source.split("\n");
  let inCode = false;
  let codeLang = "";
  let buffer: string[] = [];

  const flushText = () => {
    if (buffer.length > 0) {
      blocks.push({ kind: "text", content: buffer.join("\n") });
      buffer = [];
    }
  };

  const flushCode = () => {
    blocks.push({ kind: "code", lang: codeLang, content: buffer.join("\n") });
    buffer = [];
    codeLang = "";
  };

  for (const line of lines) {
    const fence = line.match(/^```([A-Za-z0-9_+-]*)\s*$/);
    if (fence) {
      if (!inCode) {
        flushText();
        inCode = true;
        codeLang = fence[1] ?? "";
      } else {
        flushCode();
        inCode = false;
      }
    } else {
      buffer.push(line);
    }
  }

  if (inCode) {
    flushCode();
  } else {
    flushText();
  }
  return blocks;
}

function renderInline(text: string): React.ReactNode[] {
  const tokens: React.ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|https?:\/\/[^\s)<>]+)/g;
  let lastIndex = 0;
  let keyIdx = 0;

  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      tokens.push(
        <Fragment key={`t-${keyIdx++}`}>
          {text.slice(lastIndex, index)}
        </Fragment>,
      );
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      tokens.push(
        <code key={`c-${keyIdx++}`} className="node-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      tokens.push(
        <strong key={`b-${keyIdx++}`} className="font-semibold text-[#1D1D1F]">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("http://") || token.startsWith("https://")) {
      tokens.push(
        <a
          key={`a-${keyIdx++}`}
          href={token}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[#0066CC] underline-offset-2 hover:underline"
        >
          {token}
        </a>,
      );
    }
    lastIndex = index + token.length;
  }

  if (lastIndex < text.length) {
    tokens.push(
      <Fragment key={`e-${keyIdx++}`}>{text.slice(lastIndex)}</Fragment>,
    );
  }
  return tokens;
}

function CodeFence({ lang, content }: { lang: string; content: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="my-2.5 overflow-hidden rounded-[12px] bg-[#F5F5F7]">
      <div className="flex items-center justify-between border-b border-[#E8E8ED] px-3.5 py-1.5">
        <span className="font-mono text-[11px] text-[#86868B]">
          {lang || "code"}
        </span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex cursor-pointer items-center gap-1 text-[11.5px] text-[#6E6E73] transition-colors hover:text-[#1D1D1F]"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-[#1D7D38]" />
              <span className="text-[#1D7D38]">已复制</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>复制</span>
            </>
          )}
        </button>
      </div>
      <pre className="overflow-x-auto px-3.5 py-3 font-mono text-[12.5px] leading-[1.6] text-[#1D1D1F]">
        <code>{content}</code>
      </pre>
    </div>
  );
}

export function MarkdownMessage({ content }: { content: string }) {
  const blocks = splitBlocks(content);

  return (
    <div className="space-y-2 text-[14.5px] leading-[1.62] text-[#1D1D1F]">
      {blocks.map((block, idx) => {
        if (block.kind === "code") {
          return (
            <CodeFence
              key={`code-${idx}`}
              lang={block.lang}
              content={block.content}
            />
          );
        }

        const lines = block.content.split("\n");
        return (
          <div key={`txt-${idx}`} className="space-y-1.5">
            {lines.map((line, lIdx) => {
              const trimmed = line.trim();
              if (!trimmed) return <div key={lIdx} className="h-1" />;

              const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
              if (headingMatch) {
                const level = headingMatch[1]!.length;
                const text = headingMatch[2]!;
                return (
                  <div
                    key={lIdx}
                    className={
                      level === 1
                        ? "pt-1 text-[17px] font-semibold text-[#1D1D1F]"
                        : level === 2
                          ? "pt-1 text-[15.5px] font-semibold text-[#1D1D1F]"
                          : "pt-0.5 text-[14.5px] font-semibold text-[#1D1D1F]"
                    }
                  >
                    {renderInline(text)}
                  </div>
                );
              }

              const bulletMatch = trimmed.match(/^[-*]\s+(.+)$/);
              if (bulletMatch) {
                return (
                  <div key={lIdx} className="flex items-start gap-2 pl-1">
                    <span className="mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full bg-[#86868B]" />
                    <span className="min-w-0 flex-1 break-words">
                      {renderInline(bulletMatch[1]!)}
                    </span>
                  </div>
                );
              }

              return (
                <p key={lIdx} className="m-0 break-words whitespace-pre-wrap">
                  {renderInline(line)}
                </p>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
