import crypto from "crypto";

export const LINK_SCHEMES = ["http://", "https://", "mailto:"] as const;

export const QUICK_ADD_MAX_CHARS = 160;
export const TITLE_MAX_CHARS = 140;
export const CONTENT_MAX_CHARS = 500;
export const DESCRIPTION_MAX_CHARS = 16_000;
export const TRUNCATED_SUFFIX = "\n\n[truncated]";
export const ELLIPSIS = "...";
export const DESCRIPTION_SUBTITLE = "Saved with description";

export const HISTORY_STORAGE_KEY = "todoist.quickCaptureHistory";
export const HISTORY_LIMIT = 50;
export const DEBOUNCE_MS = 10_000;

const WHITESPACE_RE = /\s+/g;
const LINE_SPLIT_RE = /\r\n|[\r\n\u2028\u2029]/;

export type ClipboardInput = {
  text?: string | null;
  file?: string | null;
  html?: string | null;
};

export type SkipCode = "empty" | "file" | "no_selection" | "accessibility" | "unsupported";

export type SkipAction = {
  kind: "skip";
  code: SkipCode;
  title: string;
  message: string;
};

export type QuickAddAction = {
  kind: "quickAdd";
  text: string;
  content: string;
};

export type StructuredTaskAction = {
  kind: "structuredTask";
  content: string;
  description?: string;
  subtitleHint?: string;
};

export type SaveAction = QuickAddAction | StructuredTaskAction;
export type CaptureAction = SkipAction | SaveAction;

export type SavedRecord = {
  fingerprint: string;
  taskId: string;
  content: string;
  due?: string;
  savedAt: number;
};

export type TaskLiveness = "open" | "closed" | "unknown";

export type TaskLivenessFields = {
  checked?: boolean | null;
  is_completed?: boolean | null;
  completed_at?: string | null;
  is_deleted?: boolean | null;
};

export const SKIP_EMPTY: SkipAction = {
  kind: "skip",
  code: "empty",
  title: "Clipboard Empty",
  message: "Nothing to save to Todoist.",
};

export const SKIP_FILE: SkipAction = {
  kind: "skip",
  code: "file",
  title: "Cannot Save Clipboard",
  message: "Copied file skipped. Copy text or a link instead.",
};

export const SKIP_UNSUPPORTED: SkipAction = {
  kind: "skip",
  code: "unsupported",
  title: "Cannot Save Clipboard",
  message: "Clipboard does not contain savable text. Copy text or a link instead.",
};

export const SKIP_NO_SELECTION: SkipAction = {
  kind: "skip",
  code: "no_selection",
  title: "No Text Selected",
  message: "Select some text and try again.",
};

export const SKIP_ACCESSIBILITY: SkipAction = {
  kind: "skip",
  code: "accessibility",
  title: "Accessibility Permission Required",
  message: "Grant Raycast Accessibility permission to capture selected text.",
};

export function collapseWhitespace(text: string): string {
  return text.replace(WHITESPACE_RE, " ").trim();
}

export function splitLines(text: string): string[] {
  return text.split(LINE_SPLIT_RE);
}

export function isSupportedLink(text: string): boolean {
  const lower = text.toLowerCase();
  return LINK_SCHEMES.some((scheme) => lower.startsWith(scheme)) && !/\s/.test(text);
}

export function escapeLinkText(text: string): string {
  return text.replace(/\[/g, "\\[").replace(/\]/g, "\\]");
}

export function escapeLinkUrl(url: string): string {
  return url.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

export function shorten(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }

  const space = text.lastIndexOf(" ", limit);
  const head = space > Math.floor(limit / 2) ? text.slice(0, space) : text.slice(0, limit);
  return head.trimEnd() + ELLIPSIS;
}

export function capDescription(text: string): string {
  if (text.length <= DESCRIPTION_MAX_CHARS) {
    return text;
  }

  return text.slice(0, DESCRIPTION_MAX_CHARS - TRUNCATED_SUFFIX.length).trimEnd() + TRUNCATED_SUFFIX;
}

export function fitsQuickAdd(text: string): boolean {
  return splitLines(text).length === 1 && text.length <= QUICK_ADD_MAX_CHARS;
}

export function usableTitle(rawTitle: string | null | undefined, url: string): string | undefined {
  const title = collapseWhitespace(rawTitle ?? "");
  return title && title !== url ? title : undefined;
}

export function linkTask(url: string, title?: string): StructuredTaskAction {
  const candidates: string[] = [];
  if (title) {
    candidates.push(`[${escapeLinkText(title)}](${escapeLinkUrl(url)})`);
  }
  candidates.push(url);

  for (const content of candidates) {
    if (content.length <= CONTENT_MAX_CHARS) {
      return { kind: "structuredTask", content };
    }
  }

  return {
    kind: "structuredTask",
    content: shorten(title || url, TITLE_MAX_CHARS),
    description: capDescription(url),
    subtitleHint: DESCRIPTION_SUBTITLE,
  };
}

export function textTask(text: string): StructuredTaskAction {
  const [firstLine, ...rest] = splitLines(text);
  const title = collapseWhitespace(firstLine);

  let content: string;
  let description: string;

  if (title.length <= TITLE_MAX_CHARS) {
    content = title;
    const firstNonBlankIdx = rest.findIndex((line) => line.trim().length > 0);
    description = firstNonBlankIdx === -1 ? "" : rest.slice(firstNonBlankIdx).join("\n").trimEnd();
  } else {
    content = shorten(title, TITLE_MAX_CHARS);
    description = text;
  }

  if (!description) {
    return { kind: "structuredTask", content };
  }

  return {
    kind: "structuredTask",
    content,
    description: capDescription(description),
    subtitleHint: DESCRIPTION_SUBTITLE,
  };
}

export function classifyText(text: string): SaveAction {
  if (isSupportedLink(text)) {
    return linkTask(text);
  }

  if (fitsQuickAdd(text)) {
    return { kind: "quickAdd", text, content: text };
  }

  return textTask(text);
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeFilePath(file: string): string {
  let normalized = file.trim();
  if (normalized.toLowerCase().startsWith("file://")) {
    normalized = normalized.slice("file://".length);
    if (normalized.toLowerCase().startsWith("localhost/")) {
      normalized = normalized.slice("localhost".length);
    }
    // Strip leading slash before Windows drive letters like /C:/path
    if (/^\/[A-Za-z]:[\\/]/.test(normalized)) {
      normalized = normalized.slice(1);
    }
  }
  return safeDecodeURIComponent(normalized);
}

function extractFileName(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function isFileWithoutUserText(input: ClipboardInput): boolean {
  const rawFile = input.file?.trim();
  if (!rawFile) {
    return false;
  }

  const text = (input.text ?? "").trim();
  if (!text) {
    return true;
  }

  const normalizedPath = normalizeFilePath(rawFile);
  const fileName = extractFileName(normalizedPath);

  if (text === rawFile || text === normalizedPath) {
    return true;
  }

  if (!fileName) {
    return false;
  }

  if (text === fileName) {
    return true;
  }

  // Finder/Explorer may copy multiple files with newline-separated filenames where `file` is the first item.
  const lines = splitLines(text)
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    lines.length > 1 && lines[0] === fileName && lines.every((line) => !line.includes("/") && !line.includes("\\"))
  );
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g, (entity, body: string) => {
    switch (body) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "nbsp":
        return " ";
      default:
        if (body.startsWith("#x") || body.startsWith("#X")) {
          const codePoint = Number.parseInt(body.slice(2), 16);
          return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
            ? String.fromCodePoint(codePoint)
            : entity;
        }
        if (body.startsWith("#")) {
          const codePoint = Number.parseInt(body.slice(1), 10);
          return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
            ? String.fromCodePoint(codePoint)
            : entity;
        }
        return entity;
    }
  });
}

export function extractSingleHtmlLink(html: string | null | undefined): { href: string; title: string } | undefined {
  if (!html) {
    return undefined;
  }

  const fragmentMatch = /<!--StartFragment-->([\s\S]*?)<!--EndFragment-->/i.exec(html);
  let body = (fragmentMatch ? fragmentMatch[1] : html)
    .replace(/<!DOCTYPE[^>]*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<\/?(html|body|meta)\b[^>]*>/gi, "")
    .trim();

  // Unwrap a single outer span/p/div if present
  const wrapperMatch = /^<(span|p|div)\b[^>]*>([\s\S]*?)<\/\1>$/i.exec(body);
  if (wrapperMatch) {
    body = wrapperMatch[2].trim();
  }

  const anchorMatch = /^<a\b([^>]*)>([\s\S]*?)<\/a>$/i.exec(body);
  if (!anchorMatch) {
    return undefined;
  }

  const [, attrs, innerHtml] = anchorMatch;
  if (/<a\b/i.test(innerHtml)) {
    return undefined;
  }

  const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
  const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3];
  if (!rawHref) {
    return undefined;
  }

  const href = decodeHtmlEntities(rawHref).trim();
  if (!isSupportedLink(href)) {
    return undefined;
  }

  const plainInnerText = collapseWhitespace(decodeHtmlEntities(innerHtml.replace(/<[^>]+>/g, " ")));
  return { href, title: plainInnerText };
}

export function classifyClipboard(input: ClipboardInput): CaptureAction {
  if (isFileWithoutUserText(input)) {
    return SKIP_FILE;
  }

  const text = (input.text ?? "").trim();
  const htmlLink = extractSingleHtmlLink(input.html);

  if (text && isSupportedLink(text)) {
    const title = htmlLink && htmlLink.href === text ? usableTitle(htmlLink.title, text) : undefined;
    return linkTask(text, title);
  }

  if (!text) {
    if (htmlLink) {
      return linkTask(htmlLink.href, usableTitle(htmlLink.title, htmlLink.href));
    }
    if ((input.html ?? "").trim().length > 0) {
      return SKIP_UNSUPPORTED;
    }
    return SKIP_EMPTY;
  }

  return classifyText(text);
}

export function classifySelectedText(rawText: string | null | undefined): CaptureAction {
  const text = (rawText ?? "").trim();
  if (!text) {
    return SKIP_NO_SELECTION;
  }

  return classifyText(text);
}

export function classifySelectionError(error: unknown): SkipAction {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/accessibility|permission|not trusted/i.test(message)) {
    return SKIP_ACCESSIBILITY;
  }
  return SKIP_NO_SELECTION;
}

export function actionFingerprint(action: SaveAction): string {
  const fields =
    action.kind === "quickAdd"
      ? ["quickAdd", action.text, null]
      : ["structuredTask", action.content, action.description ?? null];
  return crypto.createHash("sha256").update(JSON.stringify(fields), "utf8").digest("hex");
}

export function parseHistory(raw: string | undefined): SavedRecord[] {
  if (!raw) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) {
    return [];
  }

  const records: SavedRecord[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.fingerprint === "string" &&
      candidate.fingerprint.length > 0 &&
      typeof candidate.taskId === "string" &&
      candidate.taskId.length > 0 &&
      typeof candidate.content === "string" &&
      typeof candidate.savedAt === "number" &&
      Number.isFinite(candidate.savedAt)
    ) {
      records.push({
        fingerprint: candidate.fingerprint,
        taskId: candidate.taskId,
        content: candidate.content,
        ...(typeof candidate.due === "string" && candidate.due.length > 0 ? { due: candidate.due } : {}),
        savedAt: candidate.savedAt,
      });
    }
  }

  return records;
}

export function recordSavedTask(history: SavedRecord[], record: SavedRecord, limit = HISTORY_LIMIT): SavedRecord[] {
  const next: SavedRecord[] = [record];
  const seen = new Set<string>([record.fingerprint]);

  for (const existing of history) {
    if (next.length >= limit) {
      break;
    }
    if (!seen.has(existing.fingerprint)) {
      seen.add(existing.fingerprint);
      next.push(existing);
    }
  }

  return next.slice(0, limit);
}

export async function findDuplicate(
  action: SaveAction,
  history: SavedRecord[],
  options: {
    now: number;
    checkTaskLiveness: (taskId: string) => Promise<TaskLiveness>;
    debounceMs?: number;
  },
): Promise<{ duplicate?: SavedRecord; history: SavedRecord[]; historyChanged: boolean }> {
  const debounceMs = options.debounceMs ?? DEBOUNCE_MS;
  const fingerprint = actionFingerprint(action);
  const existing = history.find((record) => record.fingerprint === fingerprint);

  if (!existing) {
    return { duplicate: undefined, history, historyChanged: false };
  }

  const ageMs = options.now - existing.savedAt;
  if (ageMs >= 0 && ageMs < debounceMs) {
    return { duplicate: existing, history, historyChanged: false };
  }

  const status = await options.checkTaskLiveness(existing.taskId);
  if (status === "closed") {
    return {
      duplicate: undefined,
      history: history.filter((record) => record !== existing),
      historyChanged: true,
    };
  }

  return { duplicate: existing, history, historyChanged: false };
}

export function isTaskClosed(task: TaskLivenessFields): boolean {
  return Boolean(task.checked || task.is_completed || task.completed_at || task.is_deleted);
}

export function isNotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const maybeError = error as { response?: { status?: number }; status?: number };
  return maybeError.response?.status === 404 || maybeError.status === 404;
}

export function formatDueLabel(
  due: { string?: string | null; date?: string | null; datetime?: string | null } | null | undefined,
): string | undefined {
  if (!due) {
    return undefined;
  }

  const label = due.string || due.date || due.datetime;
  return typeof label === "string" && label.trim().length > 0 ? label.trim() : undefined;
}

export function formatCreatedMessage(record: Pick<SavedRecord, "content" | "due">, action: SaveAction): string {
  const suffix = record.due ? `Due: ${record.due}` : action.kind === "structuredTask" ? action.subtitleHint : undefined;
  return suffix ? `${record.content} (${suffix})` : record.content;
}
