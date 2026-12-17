import crypto from "crypto";
import fs from "fs";
import path from "path";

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
export const PENDING_TTL_MS = 30_000;

const WHITESPACE_RE = /\s+/g;
const LINE_SPLIT_RE = /\r\n|[\r\n\u2028\u2029]/;
const BLOCK_TAG_RE = /<br\s*\/?>|<\/?(?:p|div|li|tr|td|th|h[1-6]|blockquote|pre)\b[^>]*>/gi;
const MIN_SHORTENED_LINK_TITLE_CHARS = 20;

export type ClipboardInput = {
  text?: string | null;
  file?: string | null;
  html?: string | null;
};

export type SkipCode = "empty" | "file" | "no_selection" | "permission" | "unsupported";

export type SkipAction = {
  kind: "skip";
  code: SkipCode;
  title: string;
  message: string;
};

export type QuickAddAction = {
  kind: "quickAdd";
  text: string;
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

export type TaskLiveness = { status: "open"; content?: string } | { status: "closed" } | { status: "unknown" };

export type DuplicateCheckResult =
  | { status: "none" }
  | { status: "duplicate"; record: SavedRecord }
  | { status: "unverified"; record: SavedRecord };

export type TaskLivenessFields = {
  checked?: boolean | null;
  completed_at?: string | null;
  is_deleted?: boolean | null;
};

export const SKIP_EMPTY: SkipAction = {
  kind: "skip",
  code: "empty",
  title: "Clipboard empty",
  message: "Nothing to save to Todoist.",
};

export const SKIP_FILE: SkipAction = {
  kind: "skip",
  code: "file",
  title: "Cannot save clipboard",
  message: "Copied file skipped. Copy text or a link instead.",
};

export const SKIP_UNSUPPORTED: SkipAction = {
  kind: "skip",
  code: "unsupported",
  title: "Cannot save clipboard",
  message: "Clipboard does not contain savable text. Copy text or a link instead.",
};

export const SKIP_NO_SELECTION: SkipAction = {
  kind: "skip",
  code: "no_selection",
  title: "No text selected",
  message: "Select some text and try again.",
};

export const SKIP_PERMISSION: SkipAction = {
  kind: "skip",
  code: "permission",
  title: "Permission required",
  message: "Grant Raycast permission to read selected text from the active app.",
};

export function collapseWhitespace(text: string): string {
  return text.replace(WHITESPACE_RE, " ").trim();
}

export function splitLines(text: string): string[] {
  return text.split(LINE_SPLIT_RE);
}

/**
 * Slices up to `maxUnits` UTF-16 code units without leaving a trailing lone high surrogate.
 */
function safeSlice(text: string, maxUnits: number): string {
  if (maxUnits <= 0) {
    return "";
  }
  if (text.length <= maxUnits) {
    return text;
  }
  const lastCode = text.charCodeAt(maxUnits - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return text.slice(0, maxUnits - 1);
  }
  return text.slice(0, maxUnits);
}

export function isSupportedLink(text: string): boolean {
  if (!text || /\s/.test(text)) {
    return false;
  }

  const lower = text.toLowerCase();
  if (lower.startsWith("mailto:")) {
    return text.length > "mailto:".length;
  }

  if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
    return false;
  }

  try {
    const parsed = new URL(text);
    return parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function normalizeUrlForComparison(url: string): string {
  const lower = url.toLowerCase();
  if (lower.startsWith("mailto:")) {
    return `mailto:${url.slice("mailto:".length).trim().toLowerCase()}`;
  }

  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return url;
  }
}

export function escapeLinkText(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\[/g, "\\[").replace(/\]/g, "\\]");
}

export function escapeLinkUrl(url: string): string {
  return url.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

export function shorten(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }

  const space = text.lastIndexOf(" ", limit);
  const head = space > Math.floor(limit / 2) ? text.slice(0, space) : safeSlice(text, limit);
  return head.trimEnd() + ELLIPSIS;
}

export function capDescription(text: string): string {
  if (text.length <= DESCRIPTION_MAX_CHARS) {
    return text;
  }

  return safeSlice(text, DESCRIPTION_MAX_CHARS - TRUNCATED_SUFFIX.length).trimEnd() + TRUNCATED_SUFFIX;
}

export function fitsQuickAdd(text: string): boolean {
  return splitLines(text).length === 1 && text.length <= QUICK_ADD_MAX_CHARS;
}

export function usableTitle(rawTitle: string | null | undefined, url: string): string | undefined {
  const title = collapseWhitespace(rawTitle ?? "");
  return title && normalizeUrlForComparison(title) !== normalizeUrlForComparison(url) ? title : undefined;
}

export function linkTask(url: string, title?: string): StructuredTaskAction {
  const escapedUrl = escapeLinkUrl(url);

  if (title) {
    const fullMarkdown = `[${escapeLinkText(title)}](${escapedUrl})`;
    if (fullMarkdown.length <= CONTENT_MAX_CHARS) {
      return { kind: "structuredTask", content: fullMarkdown };
    }

    // Try shortening a long title before falling back to the bare URL.
    const availableForTitle = Math.min(TITLE_MAX_CHARS, CONTENT_MAX_CHARS - escapedUrl.length - 4 - ELLIPSIS.length);
    if (availableForTitle >= MIN_SHORTENED_LINK_TITLE_CHARS) {
      const shortenedMarkdown = `[${escapeLinkText(shorten(title, availableForTitle))}](${escapedUrl})`;
      if (shortenedMarkdown.length <= CONTENT_MAX_CHARS) {
        return { kind: "structuredTask", content: shortenedMarkdown };
      }
    }
  }

  if (url.length <= CONTENT_MAX_CHARS) {
    return { kind: "structuredTask", content: url };
  }

  return {
    kind: "structuredTask",
    content: shorten(title || url, TITLE_MAX_CHARS),
    description: capDescription(url),
    subtitleHint: DESCRIPTION_SUBTITLE,
  };
}

export function textTask(text: string): StructuredTaskAction {
  const lines = splitLines(text);
  const [firstLine, ...rest] = lines;
  const title = collapseWhitespace(firstLine);

  let content: string;
  let description: string;

  if (title.length <= TITLE_MAX_CHARS) {
    content = title;
    const firstNonBlankIdx = rest.findIndex((line) => line.trim().length > 0);
    description = firstNonBlankIdx === -1 ? "" : rest.slice(firstNonBlankIdx).join("\n").trimEnd();
  } else {
    content = shorten(title, TITLE_MAX_CHARS);
    description = lines.join("\n").trimEnd();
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
    return { kind: "quickAdd", text };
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
  const isFileUri = normalized.toLowerCase().startsWith("file://");

  if (isFileUri) {
    const rest = normalized.slice("file://".length);
    if (rest.startsWith("/")) {
      normalized = rest;
    } else if (rest.toLowerCase().startsWith("localhost/")) {
      normalized = rest.slice("localhost".length);
    } else {
      // Preserve Windows UNC authority: file://server/share/doc.pdf -> //server/share/doc.pdf
      normalized = `//${rest}`;
    }

    normalized = safeDecodeURIComponent(normalized);

    // Strip leading slash before Windows drive letters like /C:/path
    if (/^\/[A-Za-z]:[\\/]/.test(normalized)) {
      normalized = normalized.slice(1);
    }
  }

  normalized = normalized.replace(/\\/g, "/");

  // Normalize Windows drive letter casing (c:/... -> C:/...)
  if (/^[a-z]:\//.test(normalized)) {
    normalized = normalized[0].toUpperCase() + normalized.slice(1);
  }

  return normalized;
}

function extractFileName(normalizedPath: string): string {
  const parts = normalizedPath.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function looksLikeAbsolutePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:\//.test(value);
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

  const normalizedFile = normalizeFilePath(rawFile);
  const normalizedText = normalizeFilePath(text);
  const fileName = extractFileName(normalizedFile);

  if (text === rawFile || normalizedText === normalizedFile) {
    return true;
  }

  if (fileName && text === fileName) {
    return true;
  }

  // Finder/Explorer may copy multiple files as newline-separated filenames or full paths where `file` is the first item.
  const lines = splitLines(text)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length <= 1) {
    return false;
  }

  const normalizedLines = lines.map(normalizeFilePath);
  if (normalizedLines[0] === normalizedFile && normalizedLines.every(looksLikeAbsolutePath)) {
    return true;
  }

  return (
    fileName.length > 0 && lines[0] === fileName && lines.every((line) => !line.includes("/") && !line.includes("\\"))
  );
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, body: string) => {
    const lower = body.toLowerCase();
    switch (lower) {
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
        if (lower.startsWith("#x")) {
          const codePoint = Number.parseInt(lower.slice(2), 16);
          return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
            ? String.fromCodePoint(codePoint)
            : entity;
        }
        if (lower.startsWith("#")) {
          const codePoint = Number.parseInt(lower.slice(1), 10);
          return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
            ? String.fromCodePoint(codePoint)
            : entity;
        }
        return entity;
    }
  });
}

function extractHtmlAttribute(attrs: string, targetName: string): string | undefined {
  const lowerTarget = targetName.toLowerCase();
  let i = 0;

  while (i < attrs.length) {
    while (i < attrs.length && /\s/.test(attrs[i])) {
      i += 1;
    }
    if (i >= attrs.length) {
      break;
    }

    const nameStart = i;
    while (i < attrs.length && !/[\s=/>]/.test(attrs[i])) {
      i += 1;
    }
    const name = attrs.slice(nameStart, i).toLowerCase();

    while (i < attrs.length && /\s/.test(attrs[i])) {
      i += 1;
    }

    let value: string | undefined;
    if (attrs[i] === "=") {
      i += 1;
      while (i < attrs.length && /\s/.test(attrs[i])) {
        i += 1;
      }
      const quote = attrs[i];
      if (quote === '"' || quote === "'") {
        i += 1;
        const valStart = i;
        while (i < attrs.length && attrs[i] !== quote) {
          i += 1;
        }
        value = attrs.slice(valStart, i);
        if (attrs[i] === quote) {
          i += 1;
        }
      } else {
        const valStart = i;
        while (i < attrs.length && !/[\s>]/.test(attrs[i])) {
          i += 1;
        }
        value = attrs.slice(valStart, i);
      }
    } else if (i === nameStart) {
      i += 1;
    }

    if (name === lowerTarget && value !== undefined) {
      return value;
    }
  }

  return undefined;
}

function findOpeningTagEnd(html: string, startIndex: number): number {
  let quote: '"' | "'" | undefined;
  for (let i = startIndex; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) {
        quote = undefined;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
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

  // Unwrap up to 5 nested inline/block formatting wrappers around a single anchor.
  for (let depth = 0; depth < 5; depth++) {
    const wrapperMatch = /^<(span|p|div|b|strong|i|em|u|li|h[1-6])\b[^>]*>([\s\S]*?)<\/\1>$/i.exec(body);
    if (!wrapperMatch) {
      break;
    }
    body = wrapperMatch[2].trim();
  }

  if (!/^<a(?:\s|>)/i.test(body) || !/<\/a>$/i.test(body)) {
    return undefined;
  }

  const openTagEnd = findOpeningTagEnd(body, 2);
  if (openTagEnd === -1) {
    return undefined;
  }

  const attrs = body.slice(2, openTagEnd);
  const innerHtml = body.slice(openTagEnd + 1, body.length - 4);
  if (/<a\b/i.test(innerHtml)) {
    return undefined;
  }

  const rawHref = extractHtmlAttribute(attrs, "href");
  if (!rawHref) {
    return undefined;
  }

  const href = decodeHtmlEntities(rawHref).trim();
  if (!isSupportedLink(href)) {
    return undefined;
  }

  const plainInnerText = collapseWhitespace(
    decodeHtmlEntities(innerHtml.replace(BLOCK_TAG_RE, " ").replace(/<[^>]+>/g, "")),
  );
  return { href, title: plainInnerText };
}

export function classifyClipboard(input: ClipboardInput): CaptureAction {
  if (isFileWithoutUserText(input)) {
    return SKIP_FILE;
  }

  const text = (input.text ?? "").trim();
  const htmlLink = extractSingleHtmlLink(input.html);

  if (text && isSupportedLink(text)) {
    const title =
      htmlLink && normalizeUrlForComparison(htmlLink.href) === normalizeUrlForComparison(text)
        ? usableTitle(htmlLink.title, text)
        : undefined;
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

  if (htmlLink && htmlLink.title && collapseWhitespace(text) === htmlLink.title) {
    return linkTask(htmlLink.href, usableTitle(htmlLink.title, htmlLink.href));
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

export function classifySelectionError(error: unknown): SkipAction | undefined {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/accessibility|permission|not trusted/i.test(message)) {
    return SKIP_PERMISSION;
  }
  if (/unable to get selected text|no text selected|no selection|frontmost application/i.test(message)) {
    return SKIP_NO_SELECTION;
  }
  return undefined;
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
): Promise<DuplicateCheckResult> {
  const debounceMs = options.debounceMs ?? DEBOUNCE_MS;
  const fingerprint = actionFingerprint(action);
  const existing = history.find((record) => record.fingerprint === fingerprint);

  if (!existing) {
    return { status: "none" };
  }

  const ageMs = options.now - existing.savedAt;
  if (ageMs >= 0 && ageMs < debounceMs) {
    return { status: "duplicate", record: existing };
  }

  const liveness = await options.checkTaskLiveness(existing.taskId);
  if (liveness.status === "closed") {
    return { status: "none" };
  }

  if (liveness.status === "unknown") {
    return { status: "unverified", record: existing };
  }

  const record = liveness.content ? { ...existing, content: liveness.content } : existing;
  return { status: "duplicate", record };
}

export function isTaskClosed(task: TaskLivenessFields): boolean {
  return Boolean(task.checked || task.completed_at || task.is_deleted);
}

export function getHttpStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }

  const maybeError = error as { response?: { status?: number }; status?: number };
  return maybeError.response?.status ?? maybeError.status;
}

export function isClosedTaskError(error: unknown): boolean {
  const status = getHttpStatus(error);
  return status === 400 || status === 403 || status === 404 || status === 410;
}

export function isUnauthorizedError(error: unknown): boolean {
  return getHttpStatus(error) === 401;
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

export function formatCreatedMessage(displayContent: string, due: string | undefined, action: SaveAction): string {
  const suffix = due ? `Due: ${due}` : action.kind === "structuredTask" ? action.subtitleHint : undefined;
  return suffix ? `${displayContent} (${suffix})` : displayContent;
}

const LOCK_BYPASS_TOKEN = "__bypass__";

function tryCreateExclusiveFile(lockPath: string, token: string): string {
  const fd = fs.openSync(lockPath, "wx");
  try {
    fs.writeSync(fd, token, 0, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  return token;
}

/**
 * Atomically acquires an exclusive lock file across Raycast command processes.
 * Returns a unique ownership token (required by `releaseLockFile`), or `null` if locked.
 * Reclaims locks older than `ttlMs`. Falls open on unexpected filesystem errors.
 */
export function tryAcquireLockFile(lockPath: string, ttlMs: number, now = Date.now()): string | null {
  const token = crypto.randomUUID();

  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    return tryCreateExclusiveFile(lockPath, token);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
      return LOCK_BYPASS_TOKEN;
    }

    try {
      const stat = fs.statSync(lockPath);
      if (now - stat.mtimeMs < ttlMs) {
        return null;
      }
      const stalePath = `${lockPath}.stale-${token}`;
      fs.renameSync(lockPath, stalePath);
      fs.unlinkSync(stalePath);
    } catch {
      return null;
    }

    try {
      return tryCreateExclusiveFile(lockPath, token);
    } catch {
      return null;
    }
  }
}

export function releaseLockFile(lockPath: string, token: string): void {
  if (token === LOCK_BYPASS_TOKEN) {
    return;
  }

  try {
    const current = fs.readFileSync(lockPath, "utf8");
    if (current === token) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Ignore missing or already-cleaned lock files.
  }
}

/**
 * Serializes short read-modify-write operations across processes via an exclusive lock file.
 * Returns `false` without running `fn` if the lock cannot be acquired before `maxWaitMs`.
 */
export async function withSerializedLock(
  lockPath: string,
  fn: () => Promise<void>,
  options?: { ttlMs?: number; maxWaitMs?: number; pollMs?: number },
): Promise<boolean> {
  const ttlMs = options?.ttlMs ?? 5_000;
  const maxWaitMs = options?.maxWaitMs ?? 2_000;
  const pollMs = options?.pollMs ?? 15;
  const deadline = Date.now() + maxWaitMs;

  let token = tryAcquireLockFile(lockPath, ttlMs);
  while (!token && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    token = tryAcquireLockFile(lockPath, ttlMs);
  }

  if (!token) {
    return false;
  }

  try {
    await fn();
    return true;
  } finally {
    releaseLockFile(lockPath, token);
  }
}
