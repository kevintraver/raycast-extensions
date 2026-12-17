import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type * as QuickCaptureModule from "./quickCapture";
import type { SavedRecord } from "./quickCapture";

let cachedModule: typeof QuickCaptureModule | undefined;

async function loadQuickCapture(): Promise<typeof QuickCaptureModule> {
  if (!cachedModule) {
    cachedModule = (await import(
      pathToFileURL(resolve("src/helpers/quickCapture.ts")).href
    )) as typeof QuickCaptureModule;
  }
  return cachedModule;
}

test("skips empty or whitespace-only clipboard", async () => {
  const { classifyClipboard, SKIP_EMPTY } = await loadQuickCapture();
  assert.deepEqual(classifyClipboard({ text: "" }), SKIP_EMPTY);
  assert.deepEqual(classifyClipboard({ text: "   \n\t  " }), SKIP_EMPTY);
  assert.deepEqual(classifyClipboard({}), SKIP_EMPTY);
});

test("skips copied files without user text on macOS and Windows", async () => {
  const { classifyClipboard, SKIP_FILE } = await loadQuickCapture();
  assert.deepEqual(classifyClipboard({ text: "", file: "/Users/kevin/Desktop/report.pdf" }), SKIP_FILE);
  assert.deepEqual(
    classifyClipboard({ text: "My Report.pdf", file: "file:///Users/kevin/Desktop/My%20Report.pdf" }),
    SKIP_FILE,
  );
  assert.deepEqual(classifyClipboard({ text: "report.pdf", file: "C:\\Users\\kevin\\Desktop\\report.pdf" }), SKIP_FILE);
  assert.deepEqual(classifyClipboard({ text: "a.pdf\nb.pdf", file: "file:///tmp/a.pdf" }), SKIP_FILE);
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
    content: "Review Q4 budget tomorrow #Work",
  });
});

test("skips unsupported non-text HTML clipboard like copied images", async () => {
  const { classifyClipboard, SKIP_UNSUPPORTED } = await loadQuickCapture();
  assert.deepEqual(classifyClipboard({ text: "", html: '<img src="https://example.com/a.png" />' }), SKIP_UNSUPPORTED);
});

test("handles empty selection and selection error classification", async () => {
  const { classifySelectedText, classifySelectionError, SKIP_ACCESSIBILITY, SKIP_NO_SELECTION } =
    await loadQuickCapture();
  assert.deepEqual(classifySelectedText(""), SKIP_NO_SELECTION);
  assert.deepEqual(classifySelectedText("   \n  "), SKIP_NO_SELECTION);
  assert.deepEqual(classifySelectedText(undefined), SKIP_NO_SELECTION);

  assert.deepEqual(
    classifySelectionError(new Error("Unable to get selected text from frontmost application")),
    SKIP_NO_SELECTION,
  );
  assert.deepEqual(
    classifySelectionError(new Error("Accessibility permission is required to read selected text")),
    SKIP_ACCESSIBILITY,
  );
});

test("routes short single-line non-URL text to Quick Add preserving casing and punctuation", async () => {
  const { classifyClipboard, classifySelectedText, QUICK_ADD_MAX_CHARS } = await loadQuickCapture();
  const input = "  Email Dr. O'Neill @urgent #Work tomorrow 9am p1!  \n";
  const action = classifyClipboard({ text: input });
  assert.deepEqual(action, {
    kind: "quickAdd",
    text: "Email Dr. O'Neill @urgent #Work tomorrow 9am p1!",
    content: "Email Dr. O'Neill @urgent #Work tomorrow 9am p1!",
  });

  const exactLimit = "a".repeat(QUICK_ADD_MAX_CHARS);
  assert.equal(classifySelectedText(exactLimit).kind, "quickAdd");

  const overLimit = "a".repeat(QUICK_ADD_MAX_CHARS + 1);
  assert.equal(classifySelectedText(overLimit).kind, "structuredTask");
});

test("routes bare URLs to structuredTask so @handles and #anchors are not mangled", async () => {
  const { classifySelectedText } = await loadQuickCapture();
  for (const url of [
    "https://x.com/@alice/status/123#section-2",
    "HTTP://example.com/path?a=1&b=2",
    "mailto:alice@example.com",
  ]) {
    const action = classifySelectedText(url);
    assert.deepEqual(action, { kind: "structuredTask", content: url }, url);
  }
});

test("routes URL with trailing commentary to Quick Add", async () => {
  const { classifyClipboard } = await loadQuickCapture();
  const text = "https://example.com/docs read tomorrow #Dev";
  assert.deepEqual(classifyClipboard({ text }), {
    kind: "quickAdd",
    text,
    content: text,
  });
});

test("formats Markdown links from matching clipboard HTML and escapes special characters", async () => {
  const { classifyClipboard, escapeLinkText, escapeLinkUrl } = await loadQuickCapture();
  assert.equal(escapeLinkText("RFC [123] (draft)"), "RFC \\[123\\] (draft)");
  assert.equal(escapeLinkUrl("https://en.wikipedia.org/wiki/Foo_(bar)"), "https://en.wikipedia.org/wiki/Foo_%28bar%29");

  const url = "https://en.wikipedia.org/wiki/Foo_(bar)";
  const html = `<!--StartFragment--><a href="https://en.wikipedia.org/wiki/Foo_(bar)">Foo [Bar] &amp; Baz</a><!--EndFragment-->`;
  const action = classifyClipboard({ text: url, html });

  assert.deepEqual(action, {
    kind: "structuredTask",
    content: "[Foo \\[Bar\\] & Baz](https://en.wikipedia.org/wiki/Foo_%28bar%29)",
  });
});

test("extracts HTML-only link when plain text is empty and ignores multi-link HTML", async () => {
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

test("handles long URLs and Markdown links exceeding Todoist content limit", async () => {
  const { CONTENT_MAX_CHARS, DESCRIPTION_SUBTITLE, linkTask, TITLE_MAX_CHARS } = await loadQuickCapture();
  const longUrl = "https://example.com/" + "x".repeat(CONTENT_MAX_CHARS - 25);
  const longTitle = "A".repeat(80);
  // Markdown link > 500, bare URL <= 500 -> falls back to bare URL
  assert.deepEqual(linkTask(longUrl, longTitle), {
    kind: "structuredTask",
    content: longUrl,
  });

  const hugeUrl = "https://example.com/" + "y".repeat(CONTENT_MAX_CHARS + 50);
  const action = linkTask(hugeUrl, "Release Notes");
  assert.deepEqual(action, {
    kind: "structuredTask",
    content: "Release Notes",
    description: hugeUrl,
    subtitleHint: DESCRIPTION_SUBTITLE,
  });

  const untitledHuge = linkTask(hugeUrl);
  assert.equal(untitledHuge.content.length, TITLE_MAX_CHARS + 3);
  assert.equal(untitledHuge.description, hugeUrl);
  assert.equal(untitledHuge.subtitleHint, DESCRIPTION_SUBTITLE);
});

test("routes multi-line and long text to structuredTask with clean truncation and description", async () => {
  const { classifySelectedText, DESCRIPTION_SUBTITLE, TITLE_MAX_CHARS } = await loadQuickCapture();
  const multiLine = "  First   line\r\n\r\n  Second line\r\nThird line   ";
  assert.deepEqual(classifySelectedText(multiLine), {
    kind: "structuredTask",
    content: "First line",
    description: "  Second line\nThird line",
    subtitleHint: DESCRIPTION_SUBTITLE,
  });

  const longFirstLine = Array.from({ length: 30 }, () => "word").join(" ");
  const withBody = `${longFirstLine}\nSecond paragraph`;
  const longAction = classifySelectedText(withBody);
  assert.equal(longAction.kind, "structuredTask");
  assert.ok(longAction.content.length <= TITLE_MAX_CHARS + 3);
  assert.ok(longAction.content.endsWith("..."));
  assert.equal(longAction.description, withBody);
  assert.equal(longAction.subtitleHint, DESCRIPTION_SUBTITLE);
});

test("shorten breaks on word boundary when possible and hard-cuts unbroken words", async () => {
  const { shorten, TITLE_MAX_CHARS } = await loadQuickCapture();
  const phrase = "alpha beta gamma delta epsilon";
  assert.equal(shorten(phrase, 20), "alpha beta gamma...");
  assert.equal(shorten("x".repeat(200), TITLE_MAX_CHARS), "x".repeat(TITLE_MAX_CHARS) + "...");
});

test("capDescription caps descriptions at 16,000 characters with truncated suffix", async () => {
  const { capDescription, DESCRIPTION_MAX_CHARS, TRUNCATED_SUFFIX } = await loadQuickCapture();
  const exact = "a".repeat(DESCRIPTION_MAX_CHARS);
  assert.equal(capDescription(exact), exact);

  const over = "a".repeat(DESCRIPTION_MAX_CHARS + 500);
  const capped = capDescription(over);
  assert.ok(capped.length <= DESCRIPTION_MAX_CHARS);
  assert.ok(capped.endsWith(TRUNCATED_SUFFIX));
});

test("produces identical canonical fingerprints across clipboard and selection", async () => {
  const { actionFingerprint, classifyClipboard, classifySelectedText } = await loadQuickCapture();
  const fromClipboard = classifyClipboard({ text: "  Buy coffee tomorrow  " });
  const fromSelection = classifySelectedText("Buy coffee tomorrow");
  assert.equal(fromClipboard.kind, "quickAdd");
  assert.equal(fromSelection.kind, "quickAdd");
  assert.equal(actionFingerprint(fromClipboard), actionFingerprint(fromSelection));
});

test("findDuplicate debounces immediate repeats and checks task liveness for older matches", async () => {
  const { actionFingerprint, classifySelectedText, DEBOUNCE_MS, findDuplicate } = await loadQuickCapture();
  const action = classifySelectedText("Review PR tomorrow");
  assert.equal(action.kind, "quickAdd");

  const fp = actionFingerprint(action);
  const record: SavedRecord = {
    fingerprint: fp,
    taskId: "task-123",
    content: "Review PR",
    due: "tomorrow",
    savedAt: 1_000_000,
  };

  let livenessChecks = 0;
  const checkOpen = async () => {
    livenessChecks += 1;
    return "open" as const;
  };

  // Within debounce window: short-circuits without calling Todoist
  const debounced = await findDuplicate(action, [record], {
    now: record.savedAt + DEBOUNCE_MS - 1,
    checkTaskLiveness: checkOpen,
  });
  assert.equal(debounced.duplicate?.taskId, "task-123");
  assert.equal(debounced.historyChanged, false);
  assert.equal(livenessChecks, 0);

  // After debounce window, task still open: returns duplicate
  const stillOpen = await findDuplicate(action, [record], {
    now: record.savedAt + DEBOUNCE_MS + 1_000,
    checkTaskLiveness: checkOpen,
  });
  assert.equal(stillOpen.duplicate?.taskId, "task-123");
  assert.equal(stillOpen.historyChanged, false);
  assert.equal(livenessChecks, 1);

  // After debounce window, network status unknown: fail-safe keeps duplicate
  const unknownStatus = await findDuplicate(action, [record], {
    now: record.savedAt + DEBOUNCE_MS + 2_000,
    checkTaskLiveness: async () => "unknown",
  });
  assert.equal(unknownStatus.duplicate?.taskId, "task-123");
  assert.equal(unknownStatus.historyChanged, false);

  // After debounce window, task completed/deleted: prunes record and allows re-adding
  const closed = await findDuplicate(action, [record], {
    now: record.savedAt + DEBOUNCE_MS + 3_000,
    checkTaskLiveness: async () => "closed",
  });
  assert.equal(closed.duplicate, undefined);
  assert.equal(closed.historyChanged, true);
  assert.deepEqual(closed.history, []);

  // Backward clock jump does not stay stuck in debounce
  let backwardChecked = false;
  const backward = await findDuplicate(action, [record], {
    now: record.savedAt - 5_000,
    checkTaskLiveness: async () => {
      backwardChecked = true;
      return "closed";
    },
  });
  assert.equal(backwardChecked, true);
  assert.equal(backward.duplicate, undefined);
});

test("parseHistory and recordSavedTask keep bounded valid history newest-first", async () => {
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

  // Re-recording an existing fingerprint moves it to front without duplicating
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

test("task liveness helpers and message formatters handle Todoist response shapes", async () => {
  const { DESCRIPTION_SUBTITLE, formatCreatedMessage, formatDueLabel, isNotFoundError, isTaskClosed } =
    await loadQuickCapture();
  assert.equal(isTaskClosed({ checked: false, completed_at: null, is_deleted: false }), false);
  assert.equal(isTaskClosed({ checked: true }), true);
  assert.equal(isTaskClosed({ is_completed: true }), true);
  assert.equal(isTaskClosed({ completed_at: "2026-12-17T10:00:00Z" }), true);
  assert.equal(isTaskClosed({ is_deleted: true }), true);

  assert.equal(isNotFoundError({ response: { status: 404 } }), true);
  assert.equal(isNotFoundError({ status: 404 }), true);
  assert.equal(isNotFoundError({ response: { status: 500 } }), false);
  assert.equal(isNotFoundError(new Error("timeout")), false);

  assert.equal(formatDueLabel({ string: "tomorrow", date: "2026-12-18" }), "tomorrow");
  assert.equal(formatDueLabel({ date: "2026-12-18" }), "2026-12-18");
  assert.equal(formatDueLabel(null), undefined);

  assert.equal(
    formatCreatedMessage(
      { content: "Pay rent", due: "tomorrow" },
      { kind: "quickAdd", text: "Pay rent tomorrow", content: "Pay rent tomorrow" },
    ),
    "Pay rent (Due: tomorrow)",
  );
  assert.equal(
    formatCreatedMessage(
      { content: "Meeting notes" },
      { kind: "structuredTask", content: "Meeting notes", description: "Details", subtitleHint: DESCRIPTION_SUBTITLE },
    ),
    "Meeting notes (Saved with description)",
  );
});
