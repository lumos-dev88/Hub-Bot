import type { InspectChangesResult, NodeDoctorReport } from "./types";

const REDACT_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bhn_[A-Za-z0-9_-]{6,}\b/g, replacement: "hn_[REDACTED]" },
  { pattern: /\bdtk_[A-Za-z0-9_-]{6,}\b/g, replacement: "dtk_[REDACTED]" },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, replacement: "Bearer [REDACTED]" },
  {
    pattern: /([?&](?:token|apiToken|nodeToken)=)[^&\s"']+/gi,
    replacement: "$1[REDACTED]",
  },
];

/**
 * Defense-in-depth client-side redaction for diagnostic text before copying
 * to clipboard (the Go daemon already sanitizes server-side).
 */
export function sanitizeDiagnosticText(input: string): string {
  let out = input;
  for (const rule of REDACT_PATTERNS) {
    out = out.replace(rule.pattern, rule.replacement);
  }
  return out;
}

/**
 * Formats a compact, redacted JSON diagnostic summary suitable for pasting
 * into support chats or issue reports.
 */
export function formatRedactedDiagnosticsJson(report: NodeDoctorReport): string {
  const payload = {
    generatedAt: report.generatedAt,
    nodeId: report.nodeId,
    name: report.name,
    version: report.version,
    platform: `${report.os}/${report.arch}`,
    summary: report.summary,
    checks: report.checks.map((item) => ({
      id: item.id,
      label: item.label,
      status: item.status,
      summary: sanitizeDiagnosticText(item.summary),
      ...(item.detail ? { detail: sanitizeDiagnosticText(item.detail) } : {}),
      ...(item.suggestion
        ? { suggestion: sanitizeDiagnosticText(item.suggestion) }
        : {}),
    })),
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * Returns true when a Git workspace has both uncommitted changes and commits
 * behind its tracking remote, warranting a gentle `bot/*` branch guidance bar.
 */
export function shouldShowDirtyBehindHint(
  changes: Pick<InspectChangesResult, "mode" | "behindCount" | "totalFiles" | "files"> | null,
): boolean {
  if (!changes || changes.mode !== "git") return false;
  const behind = changes.behindCount ?? 0;
  const dirtyCount = Math.max(changes.totalFiles, changes.files.length);
  return behind > 0 && dirtyCount > 0;
}

export type CopyDiagnosticsOutcome = "clipboard" | "fallback" | "manual";

/**
 * Copies text to clipboard with graceful degradation for non-HTTPS origins or
 * restricted browser contexts lacking `navigator.clipboard`.
 */
export async function copyTextGracefully(
  text: string,
): Promise<CopyDiagnosticsOutcome> {
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      await navigator.clipboard.writeText(text);
      return "clipboard";
    }
  } catch {
    // Fall through to execCommand fallback
  }

  try {
    if (typeof document !== "undefined" && document.body) {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.top = "-9999px";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      const copied = document.execCommand("copy");
      document.body.removeChild(textarea);
      if (copied) {
        return "fallback";
      }
    }
  } catch {
    // Fall through to manual copy panel
  }

  return "manual";
}
