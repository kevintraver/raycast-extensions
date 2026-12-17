import assert from "node:assert/strict";
import fs, { existsSync } from "node:fs";
import os from "node:os";
import path, { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type * as QuickCaptureModule from "./quickCapture";
import type { SavedRecord } from "./quickCapture";

let cachedModule: typeof QuickCaptureModule | undefined;

async function loadQuickCapture(): Promise<typeof QuickCaptureModule> {
  if (!cachedModule) {
    const candidate = resolve("src/helpers/quickCapture.ts");
    const modulePath = existsSync(candidate) ? candidate : resolve("extensions/todoist/src/helpers/quickCapture.ts");
    cachedModule = (await import(pathToFileURL(modulePath).href)) as typeof QuickCaptureModule;
  }
  return cachedModule;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test("skips empty or whitespace-only clipboard", async () => {
  const { classifyClipboard, SKIP_EMPTY } = await loadQuickCapture();
  assert.deepEqual(classifyClipboard({ text: "" }), SKIP_EMPTY);
  assert.deepEqual(classifyClipboard({ text: "   \n\t  " }), SKIP_EMPTY);
  assert.deepEqual(classifyClipboard({}), SKIP_EMPTY);
});

test("skips copied files without user text on macOS, Windows, and UNC shares", async () => {
  const { classifyClipboard, SKIP_FILE } = await loadQuickCapture();
  assert.deepEqual(classifyClipboard({ text: "", file: "/Users/alex/Desktop/report.pdf" }), SKIP_FILE);
  assert.deepEqual(
    classifyClipboard({ text: "My Report.pdf", file: "file:///Users/alex/Desktop/My%20Report.pdf" }),
    SKIP_FILE,
  );
  assert.deepEqual(
    classifyClipboard({ text: "My%20Literal.pdf", file: "/Users/alex/Desktop/My%20Literal.pdf" }),
    SKIP_FILE,
  );
  assert.deepEqual(
    classifyClipboard({
      text: "file:///Users/alex/Desktop/My%20Report.pdf",
      file: "/Users/alex/Desktop/My Report.pdf",
    }),
    SKIP_FILE,
  );
  assert.deepEqual(
    classifyClipboard({
      text: "C:\\Users\\alex\\Desktop\\report.pdf",
      file: "file:///c%3A/Users/alex/Desktop/report.pdf",
    }),
    SKIP_FILE,
  );
  assert.deepEqual(
    classifyClipboard({ text: "\\\\server\\share\\invoice.pdf", file: "file://server/share/invoice.pdf" }),
    SKIP_FILE,
  );
  assert.deepEqual(classifyClipboard({ text: "report.pdf", file: "C:\\Users\\alex\\Desktop\\report.pdf" }), SKIP_FILE);
  assert.deepEqual(classifyClipboard({ text: "a.pdf\nb.pdf", file: "file:///tmp/a.pdf" }), SKIP_FILE);
  assert.deepEqual(classifyClipboard({ text: "/tmp/a.pdf\n/tmp/b.pdf", file: "file:///tmp/a.pdf" }), SKIP_FILE);
});

test("keeps unrelated user text when a file field is also present", async () => {
  const { classifyClipboard } = await loadQuickCapture();
  const action = classifyClipboard({
    text: "Review Q4 budget tomorrow #Work",
    file: "/tmp/attachment.png",
  });
  assert.deepEqual(action, {
    kind: "quickAdd",
    text: "Review Q4 budget tomorrow #Work",
  });
});

test("skips unsupported non-text HTML clipboard like copied images", async () => {
  const { classifyClipboard, SKIP_UNSUPPORTED } = await loadQuickCapture();
  assert.deepEqual(classifyClipboard({ text: "", html: '<img src="https://example.com/a.png" />' }), SKIP_UNSUPPORTED);
});

test("handles empty selection and selection error classification", async () => {
  const { classifySelectedText, classifySelectionError, SKIP_NO_SELECTION, SKIP_PERMISSION } = await loadQuickCapture();
  assert.deepEqual(classifySelectedText(""), SKIP_NO_SELECTION);
  assert.deepEqual(classifySelectedText("   \n  "), SKIP_NO_SELECTION);
  assert.deepEqual(classifySelectedText(undefined), SKIP_NO_SELECTION);

  assert.deepEqual(
    classifySelectionError(new Error("Unable to get selected text from frontmost application")),
    SKIP_NO_SELECTION,
  );
  assert.deepEqual(
    classifySelectionError(new Error("Accessibility permission is required to read selected text")),
    SKIP_PERMISSION,
  );
  assert.equal(classifySelectionError(new Error("IPC transport disconnected")), undefined);
});

test("routes short single-line non-URL text to Quick Add preserving casing and punctuation", async () => {
  const { classifyClipboard, classifySelectedText, QUICK_ADD_MAX_CHARS } = await loadQuickCapture();
  const input = "  Email Dr. O'Neill @urgent #Work tomorrow 9am p1!  \n";
  assert.deepEqual(classifyClipboard({ text: input }), {
    kind: "quickAdd",
    text: "Email Dr. O'Neill @urgent #Work tomorrow 9am p1!",
  });

  assert.equal(classifySelectedText("a".repeat(QUICK_ADD_MAX_CHARS)).kind, "quickAdd");
  assert.equal(classifySelectedText("a".repeat(QUICK_ADD_MAX_CHARS + 1)).kind, "structuredTask");
});

test("routes valid bare URLs to structuredTask and rejects empty-target URLs", async () => {
  const { classifySelectedText, isSupportedLink } = await loadQuickCapture();
  for (const url of [
    "https://x.com/@alice/status/123#section-2",
    "HTTP://example.com/path?a=1&b=2",
    "mailto:alice@example.com",
  ]) {
    assert.deepEqual(classifySelectedText(url), { kind: "structuredTask", content: url }, url);
  }

  for (const invalid of ["https://", "http://", "mailto:", "https://example.com read later"]) {
    assert.equal(isSupportedLink(invalid), false, invalid);
  }
});

test("formats Markdown links from rich-text and URL clipboard HTML safely", async () => {
  const { classifyClipboard } = await loadQuickCapture();

  // Quote-aware opening tag and href parsing ignore > and href= inside other attributes and data-href
  const url = "https://en.wikipedia.org/wiki/Foo_(bar)";
  const html = `<!--StartFragment--><a title='a > b, href="https://wrong.test"' data-href="https://wrong.test" href="https://en.wikipedia.org/wiki/Foo_(bar)">Foo [Bar] &#x26; Baz\\</a><!--EndFragment-->`;
  assert.deepEqual(classifyClipboard({ text: url, html }), {
    kind: "structuredTask",
    content: "[Foo \\[Bar\\] & Baz\\\\](https://en.wikipedia.org/wiki/Foo_%28bar%29)",
  });

  // Rich-text hyperlink with inline tags preserves adjacent text without artificial spaces
  assert.deepEqual(
    classifyClipboard({
      text: "Fix Raycast: bar",
      html: '<span><a href="https://example.com/releases">Fix <b>Ray</b><code>cast</code>: bar</a></span>',
    }),
    {
      kind: "structuredTask",
      content: "[Fix Raycast: bar](https://example.com/releases)",
    },
  );

  // Browser URL copy with trailing-slash / host-casing differences still keeps page title
  assert.deepEqual(
    classifyClipboard({
      text: "https://Example.com",
      html: '<a href="https://example.com/">Example Home</a>',
    }),
    {
      kind: "structuredTask",
      content: "[Example Home](https://Example.com)",
    },
  );
});

test("extracts HTML-only link when plain text is empty and ignores multi-link or mismatched HTML", async () => {
  const { classifyClipboard, extractSingleHtmlLink } = await loadQuickCapture();
  assert.deepEqual(
    classifyClipboard({
      text: "",
      html: '<html><body><a href="https://todoist.com/app">Todoist</a></body></html>',
    }),
    {
      kind: "structuredTask",
      content: "[Todoist](https://todoist.com/app)",
    },
  );

  assert.equal(extractSingleHtmlLink('<a href="https://a.com">A</a> <a href="https://b.com">B</a>'), undefined);
  assert.deepEqual(
    classifyClipboard({
      text: "https://a.com",
      html: '<a href="https://other.com">Other</a>',
    }),
    {
      kind: "structuredTask",
      content: "https://a.com",
    },
  );
});

test("shortens long link titles before falling back to bare URL or description", async () => {
  const { CONTENT_MAX_CHARS, DESCRIPTION_SUBTITLE, linkTask, TITLE_MAX_CHARS } = await loadQuickCapture();

  const moderateUrl = "https://example.com/" + "x".repeat(380);
  const longTitle = "Quarterly planning summary " + "details ".repeat(30);
  const shortenedLink = linkTask(moderateUrl, longTitle);
  assert.equal(shortenedLink.description, undefined);
  assert.ok(shortenedLink.content.startsWith("[Quarterly planning summary"));
  assert.ok(shortenedLink.content.endsWith(`...](${moderateUrl})`));
  assert.ok(shortenedLink.content.length <= CONTENT_MAX_CHARS);

  const tightUrl = "https://example.com/" + "x".repeat(CONTENT_MAX_CHARS - 25);
  assert.deepEqual(linkTask(tightUrl, "Long Title That Cannot Fit"), {
    kind: "structuredTask",
    content: tightUrl,
  });

  const hugeUrl = "https://example.com/" + "y".repeat(CONTENT_MAX_CHARS + 50);
  assert.deepEqual(linkTask(hugeUrl, "Release Notes"), {
    kind: "structuredTask",
    content: "Release Notes",
    description: hugeUrl,
    subtitleHint: DESCRIPTION_SUBTITLE,
  });

  const untitledHuge = linkTask(hugeUrl);
  assert.equal(untitledHuge.content.length, TITLE_MAX_CHARS + 3);
  assert.equal(untitledHuge.description, hugeUrl);
});

test("routes multi-line and long text cleanly, normalizes CRLF, and preserves UTF-16 surrogate pairs", async () => {
  const {
    actionFingerprint,
    capDescription,
    classifySelectedText,
    DESCRIPTION_MAX_CHARS,
    DESCRIPTION_SUBTITLE,
    TITLE_MAX_CHARS,
    TRUNCATED_SUFFIX,
  } = await loadQuickCapture();

  const multiLine = "  First   line\r\n\r\n  Second line\r\nThird line   ";
  assert.deepEqual(classifySelectedText(multiLine), {
    kind: "structuredTask",
    content: "First line",
    description: "  Second line\nThird line",
    subtitleHint: DESCRIPTION_SUBTITLE,
  });

  const longFirstLine = Array.from({ length: 30 }, () => "word").join(" ");
  const lfAction = classifySelectedText(`${longFirstLine}\nSecond paragraph`);
  const crlfAction = classifySelectedText(`${longFirstLine}\r\nSecond paragraph`);
  assert.equal(lfAction.kind, "structuredTask");
  assert.equal(crlfAction.kind, "structuredTask");
  assert.ok(lfAction.content.length <= TITLE_MAX_CHARS + 3);
  assert.ok(lfAction.content.endsWith("..."));
  assert.equal(lfAction.description, crlfAction.description);
  assert.equal(actionFingerprint(lfAction), actionFingerprint(crlfAction));

  const emojiLine = "a".repeat(TITLE_MAX_CHARS - 1) + "😀" + "b".repeat(40);
  const emojiAction = classifySelectedText(emojiLine);
  assert.equal(emojiAction.kind, "structuredTask");
  assert.equal(hasLoneSurrogate(emojiAction.content), false);

  const hugeEmoji = "a".repeat(DESCRIPTION_MAX_CHARS - TRUNCATED_SUFFIX.length - 1) + "😀".repeat(20);
  const capped = capDescription(hugeEmoji);
  assert.ok(capped.length <= DESCRIPTION_MAX_CHARS);
  assert.ok(capped.endsWith(TRUNCATED_SUFFIX));
  assert.equal(hasLoneSurrogate(capped), false);
});

test("findDuplicate debounces repeats, surfaces live titles, separates unverified, and allows re-adding closed tasks", async () => {
  const { actionFingerprint, classifySelectedText, DEBOUNCE_MS, findDuplicate } = await loadQuickCapture();
  const action = classifySelectedText("Review PR tomorrow");
  assert.equal(action.kind, "quickAdd");

  const record: SavedRecord = {
    fingerprint: actionFingerprint(action),
    taskId: "task-123",
    content: "Review PR",
    due: "tomorrow",
    savedAt: 1_000_000,
  };

  let livenessChecks = 0;
  const checkOpen = async () => {
    livenessChecks += 1;
    return { status: "open" as const, content: "Review PR (renamed)" };
  };

  // Within debounce window: short-circuits without calling Todoist
  const debounced = await findDuplicate(action, [record], {
    now: record.savedAt + DEBOUNCE_MS - 1,
    checkTaskLiveness: checkOpen,
  });
  assert.equal(debounced.status, "duplicate");
  assert.equal(livenessChecks, 0);

  // After debounce window, task still open: returns duplicate with latest live title
  const stillOpen = await findDuplicate(action, [record], {
    now: record.savedAt + DEBOUNCE_MS + 1_000,
    checkTaskLiveness: checkOpen,
  });
  assert.equal(stillOpen.status, "duplicate");
  assert.equal(stillOpen.record.content, "Review PR (renamed)");
  assert.equal(livenessChecks, 1);

  // Transient failure: unverified (never falsely reported as confirmed duplicate)
  const unverified = await findDuplicate(action, [record], {
    now: record.savedAt + DEBOUNCE_MS + 2_000,
    checkTaskLiveness: async () => ({ status: "unknown" }),
  });
  assert.equal(unverified.status, "unverified");
  assert.equal(unverified.record.taskId, "task-123");

  // Task completed/deleted: allows re-adding
  const closed = await findDuplicate(action, [record], {
    now: record.savedAt + DEBOUNCE_MS + 3_000,
    checkTaskLiveness: async () => ({ status: "closed" }),
  });
  assert.equal(closed.status, "none");

  // Backward clock jump does not stay stuck in debounce
  let backwardChecked = false;
  const backward = await findDuplicate(action, [record], {
    now: record.savedAt - 5_000,
    checkTaskLiveness: async () => {
      backwardChecked = true;
      return { status: "closed" };
    },
  });
  assert.equal(backwardChecked, true);
  assert.equal(backward.status, "none");
});

test("parseHistory and recordSavedTask handle corrupt data and bounded history", async () => {
  const { HISTORY_LIMIT, parseHistory, recordSavedTask } = await loadQuickCapture();
  assert.deepEqual(parseHistory(undefined), []);
  assert.deepEqual(parseHistory("not json"), []);
  assert.deepEqual(parseHistory(JSON.stringify({ wrong: true })), []);

  const valid: SavedRecord = {
    fingerprint: "fp-1",
    taskId: "1",
    content: "Task 1",
    savedAt: 100,
  };
  const parsed = parseHistory(
    JSON.stringify([valid, { fingerprint: "", taskId: "2" }, null, { ...valid, fingerprint: "fp-2", due: "today" }]),
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].due, "today");

  let history: SavedRecord[] = [];
  for (let i = 0; i < HISTORY_LIMIT + 10; i++) {
    history = recordSavedTask(history, {
      fingerprint: `fp-${i}`,
      taskId: String(i),
      content: `Task ${i}`,
      savedAt: i,
    });
  }
  assert.equal(history.length, HISTORY_LIMIT);
  assert.equal(history[0].taskId, String(HISTORY_LIMIT + 9));

  const updated = recordSavedTask(history, {
    fingerprint: `fp-${HISTORY_LIMIT}`,
    taskId: "replacement",
    content: "Updated",
    savedAt: 9999,
  });
  assert.equal(updated.length, HISTORY_LIMIT);
  assert.equal(updated[0].taskId, "replacement");
  assert.equal(updated.filter((r) => r.fingerprint === `fp-${HISTORY_LIMIT}`).length, 1);
});

test("atomic file locks prevent concurrent capture races, reclaim stale locks, and serialize updates", async () => {
  const { releaseLockFile, tryAcquireLockFile, withSerializedLock } = await loadQuickCapture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "todoist-capture-lock-"));

  try {
    const captureLock = path.join(dir, "capture.lock");
    const firstToken = tryAcquireLockFile(captureLock, 30_000);
    assert.ok(firstToken);
    assert.equal(tryAcquireLockFile(captureLock, 30_000), null);

    // Stale lock (older than ttl) is reclaimed by a new owner, and the stale owner cannot delete the successor's lock
    const secondToken = tryAcquireLockFile(captureLock, 1_000, Date.now() + 5_000);
    assert.ok(secondToken);
    assert.notEqual(secondToken, firstToken);
    releaseLockFile(captureLock, firstToken);
    assert.equal(tryAcquireLockFile(captureLock, 30_000), null);
    releaseLockFile(captureLock, secondToken);
    const thirdToken = tryAcquireLockFile(captureLock, 30_000);
    assert.ok(thirdToken);
    releaseLockFile(captureLock, thirdToken);

    // Serialized lock prevents lost updates across concurrent async read-modify-write ops
    const historyLock = path.join(dir, "history.lock");
    const state: string[] = [];
    await Promise.all(
      ["first", "second", "third"].map((item) =>
        withSerializedLock(historyLock, async () => {
          const snapshot = [...state];
          await new Promise((r) => setTimeout(r, 20));
          state.length = 0;
          state.push(...snapshot, item);
        }),
      ),
    );
    assert.equal(state.length, 3);
    assert.deepEqual(new Set(state), new Set(["first", "second", "third"]));

    // Timed-out serialized lock does not run the critical section concurrently
    const heldToken = tryAcquireLockFile(historyLock, 30_000);
    assert.ok(heldToken);
    let ranWithoutLock = false;
    const acquired = await withSerializedLock(
      historyLock,
      async () => {
        ranWithoutLock = true;
      },
      { maxWaitMs: 30, pollMs: 10 },
    );
    assert.equal(acquired, false);
    assert.equal(ranWithoutLock, false);
    releaseLockFile(historyLock, heldToken);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("task liveness and HTTP status classification distinguish 401 from 403/404", async () => {
  const { isClosedTaskError, isTaskClosed, isUnauthorizedError } = await loadQuickCapture();
  assert.equal(isTaskClosed({ checked: false, completed_at: null, is_deleted: false }), false);
  assert.equal(isTaskClosed({ checked: true }), true);
  assert.equal(isTaskClosed({ completed_at: "2026-12-17T10:00:00Z" }), true);
  assert.equal(isTaskClosed({ is_deleted: true }), true);

  assert.equal(isClosedTaskError({ response: { status: 404 } }), true);
  assert.equal(isClosedTaskError({ response: { status: 403 } }), true);
  assert.equal(isClosedTaskError({ response: { status: 500 } }), false);
  assert.equal(isUnauthorizedError({ response: { status: 401 } }), true);
  assert.equal(isUnauthorizedError({ response: { status: 403 } }), false);
});
