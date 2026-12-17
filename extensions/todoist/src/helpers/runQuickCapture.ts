import path from "path";

import {
  Clipboard,
  closeMainWindow,
  environment,
  Keyboard,
  LocalStorage,
  open,
  PopToRootType,
  showHUD,
  showToast,
  Toast,
} from "@raycast/api";
import { showFailureToast } from "@raycast/utils";
import removeMarkdown from "remove-markdown";

import { addLabel, createTask, getTask, quickAddTask } from "../api";
import { isTodoistInstalled } from "../hooks/useIsTodoistInstalled";

import { extractLabels } from "./labels";
import { refreshMenuBarCommand } from "./menu-bar";
import {
  actionFingerprint,
  CaptureAction,
  findDuplicate,
  formatCreatedMessage,
  formatDueLabel,
  HISTORY_STORAGE_KEY,
  isClosedTaskError,
  isTaskClosed,
  isUnauthorizedError,
  parseHistory,
  PENDING_TTL_MS,
  recordSavedTask,
  releaseLockFile,
  SaveAction,
  SavedRecord,
  TaskLiveness,
  tryAcquireLockFile,
  withSerializedLock,
} from "./quickCapture";
import { getTaskAppUrl, getTaskUrl } from "./tasks";
import { withTodoistApi } from "./withTodoistApi";

const TASK_LIVENESS_TIMEOUT_MS = 5_000;
const LABEL_CREATE_TIMEOUT_MS = 5_000;
const TASK_CREATE_TIMEOUT_MS = 15_000;

const OPEN_TASK_SHORTCUT: Keyboard.Shortcut = {
  macOS: { modifiers: ["cmd", "shift"], key: "o" },
  Windows: { modifiers: ["ctrl", "shift"], key: "o" },
};

const COPY_URL_SHORTCUT: Keyboard.Shortcut = {
  macOS: { modifiers: ["cmd", "shift"], key: "c" },
  Windows: { modifiers: ["ctrl", "shift"], key: "c" },
};

export type QuickCapturePreferences = {
  shouldCloseMainWindow?: boolean;
  autoCreateLabels?: boolean;
};

function getLocksDir(): string {
  return path.join(environment.supportPath, "quick-capture-locks");
}

function getCaptureLockPath(fingerprint: string): string {
  return path.join(getLocksDir(), `capture-${fingerprint.slice(0, 24)}.lock`);
}

function getHistoryLockPath(): string {
  return path.join(getLocksDir(), "history.lock");
}

function getFailureMessage(title: string, error: unknown): string {
  return error instanceof Error && error.message ? `${title}: ${error.message}` : title;
}

export async function showCaptureFailure(title: string, error: unknown, shouldCloseMainWindow: boolean): Promise<void> {
  if (shouldCloseMainWindow) {
    await showHUD(getFailureMessage(title, error), { clearRootSearch: true });
  } else {
    await showFailureToast(error, { title });
  }
}

function getDisplayTitle(content: string): string {
  const plain = removeMarkdown(content).trim();
  return plain || content;
}

async function safeIsTodoistInstalled(): Promise<boolean> {
  try {
    return await isTodoistInstalled();
  } catch {
    return false;
  }
}

async function loadHistory(): Promise<SavedRecord[]> {
  try {
    const raw = await LocalStorage.getItem<string>(HISTORY_STORAGE_KEY);
    return parseHistory(raw);
  } catch {
    return [];
  }
}

async function persistHistory(records: SavedRecord[]): Promise<void> {
  try {
    await LocalStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Storage failures must not turn a successfully created task into an error.
  }
}

async function mergeAndPersistRecord(record: SavedRecord): Promise<void> {
  await withSerializedLock(getHistoryLockPath(), async () => {
    let raw: string | undefined;
    try {
      raw = await LocalStorage.getItem<string>(HISTORY_STORAGE_KEY);
    } catch {
      // Do not overwrite existing history if LocalStorage could not be read.
      return;
    }
    await persistHistory(recordSavedTask(parseHistory(raw), record));
  });
}

async function checkTaskLiveness(taskId: string): Promise<TaskLiveness> {
  try {
    const task = await getTask(taskId, { timeout: TASK_LIVENESS_TIMEOUT_MS });
    return isTaskClosed(task) ? { status: "closed" } : { status: "open", content: task.content || undefined };
  } catch (error) {
    if (isUnauthorizedError(error)) {
      throw error;
    }
    return isClosedTaskError(error) ? { status: "closed" } : { status: "unknown" };
  }
}

async function openTaskInTodoist(taskId: string): Promise<void> {
  const isInstalled = await safeIsTodoistInstalled();
  await open(isInstalled ? getTaskAppUrl(taskId) : getTaskUrl(taskId));
}

async function attachCreatedToastActions(toast: Toast, taskId: string): Promise<void> {
  const isInstalled = await safeIsTodoistInstalled();

  toast.primaryAction = {
    title: "Open Task",
    shortcut: OPEN_TASK_SHORTCUT,
    onAction: async () => {
      await open(isInstalled ? getTaskAppUrl(taskId) : getTaskUrl(taskId));
    },
  };

  toast.secondaryAction = {
    title: "Copy Task URL",
    shortcut: COPY_URL_SHORTCUT,
    onAction: async () => {
      await Clipboard.copy(getTaskUrl(taskId));
    },
  };
}

async function createTaskFromAction(
  action: SaveAction,
  options: { autoCreateLabels: boolean },
): Promise<{ id: string; content: string; due?: string }> {
  if (action.kind === "quickAdd") {
    if (options.autoCreateLabels) {
      const labelsToCreate = Array.from(new Set(extractLabels(action.text)));
      if (labelsToCreate.length > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled(
            labelsToCreate.map(async (label) => addLabel({ name: label }, { data: undefined, setData: () => {} })),
          ),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, LABEL_CREATE_TIMEOUT_MS);
          }),
        ]);
        if (timer) {
          clearTimeout(timer);
        }
      }
    }

    const task = await quickAddTask({ text: action.text, auto_reminder: true }, { timeout: TASK_CREATE_TIMEOUT_MS });
    if (!task.id) {
      throw new Error("Todoist did not return a task ID.");
    }

    return {
      id: task.id,
      content: task.content || action.text,
      due: formatDueLabel(task.due),
    };
  }

  const task = await createTask(
    {
      content: action.content,
      ...(action.description ? { description: action.description } : {}),
    },
    { timeout: TASK_CREATE_TIMEOUT_MS },
  );

  if (!task.id) {
    throw new Error("Todoist did not return a task ID.");
  }

  return {
    id: task.id,
    content: task.content || action.content,
  };
}

async function createAndConfirmTask(
  action: SaveAction,
  fingerprint: string,
  options: { autoCreateLabels: boolean; shouldCloseMainWindow: boolean; toast?: Toast },
): Promise<void> {
  const created = await createTaskFromAction(action, { autoCreateLabels: options.autoCreateLabels });
  const record: SavedRecord = {
    fingerprint,
    taskId: created.id,
    content: created.content,
    ...(created.due ? { due: created.due } : {}),
    savedAt: Date.now(),
  };

  await mergeAndPersistRecord(record);

  const message = formatCreatedMessage(getDisplayTitle(record.content), record.due, action);
  if (options.shouldCloseMainWindow) {
    await showHUD(`Task created: ${message}`, { clearRootSearch: true });
  } else if (options.toast) {
    options.toast.style = Toast.Style.Success;
    options.toast.title = "Task created";
    options.toast.message = message;
    await attachCreatedToastActions(options.toast, record.taskId);
  }

  await refreshMenuBarCommand();
}

function buildCreateAnywayAction(
  toast: Toast,
  action: SaveAction,
  fingerprint: string,
  autoCreateLabels: boolean,
): Toast.ActionOptions {
  return {
    title: "Create Anyway",
    onAction: async () => {
      const lockPath = getCaptureLockPath(fingerprint);
      const lockToken = tryAcquireLockFile(lockPath, PENDING_TTL_MS);
      if (!lockToken) {
        toast.style = Toast.Style.Success;
        toast.title = "Already saving this task";
        return;
      }

      toast.style = Toast.Style.Animated;
      toast.title = "Creating task";
      toast.message = undefined;
      toast.primaryAction = undefined;
      toast.secondaryAction = undefined;

      try {
        await createAndConfirmTask(action, fingerprint, {
          autoCreateLabels,
          shouldCloseMainWindow: false,
          toast,
        });
      } catch (error) {
        await showCaptureFailure("Unable to create task", error, false);
      } finally {
        releaseLockFile(lockPath, lockToken);
      }
    },
  };
}

export async function runQuickCapture(action: CaptureAction, preferences: QuickCapturePreferences): Promise<void> {
  const shouldCloseMainWindow = Boolean(preferences.shouldCloseMainWindow);
  const autoCreateLabels = Boolean(preferences.autoCreateLabels);

  if (action.kind === "skip") {
    if (shouldCloseMainWindow) {
      await showHUD(`${action.title}: ${action.message}`, { clearRootSearch: true });
    } else {
      await showToast({
        style: Toast.Style.Failure,
        title: action.title,
        message: action.message,
      });
    }
    return;
  }

  const runAuthorized = withTodoistApi(async () => {
    const fingerprint = actionFingerprint(action);
    const lockPath = getCaptureLockPath(fingerprint);
    const lockToken = tryAcquireLockFile(lockPath, PENDING_TTL_MS);
    if (!lockToken) {
      if (shouldCloseMainWindow) {
        await showHUD("Already saving this task", { clearRootSearch: true });
      } else {
        await showToast({ style: Toast.Style.Success, title: "Already saving this task" });
      }
      return;
    }

    let toast: Toast | undefined;
    try {
      if (shouldCloseMainWindow) {
        await closeMainWindow({ clearRootSearch: true, popToRootType: PopToRootType.Immediate });
      } else {
        toast = await showToast({ style: Toast.Style.Animated, title: "Creating task" });
      }

      const history = await loadHistory();
      const duplicateCheck = await findDuplicate(action, history, {
        now: Date.now(),
        checkTaskLiveness,
      });

      if (duplicateCheck.status === "duplicate") {
        const displayTitle = getDisplayTitle(duplicateCheck.record.content);
        if (shouldCloseMainWindow) {
          await showHUD(`Already saved: ${displayTitle}`, { clearRootSearch: true });
        } else if (toast) {
          toast.style = Toast.Style.Success;
          toast.title = "Already saved";
          toast.message = displayTitle;
          toast.primaryAction = {
            title: "Open Task",
            shortcut: OPEN_TASK_SHORTCUT,
            onAction: () => openTaskInTodoist(duplicateCheck.record.taskId),
          };
          toast.secondaryAction = buildCreateAnywayAction(toast, action, fingerprint, autoCreateLabels);
        }
        return;
      }

      if (duplicateCheck.status === "unverified") {
        const displayTitle = getDisplayTitle(duplicateCheck.record.content);
        if (shouldCloseMainWindow) {
          await showHUD("Could not verify existing task. Try again.", { clearRootSearch: true });
        } else if (toast) {
          toast.style = Toast.Style.Failure;
          toast.title = "Could not verify existing task";
          toast.message = displayTitle;
          toast.primaryAction = buildCreateAnywayAction(toast, action, fingerprint, autoCreateLabels);
          toast.secondaryAction = {
            title: "Open Existing Task",
            shortcut: OPEN_TASK_SHORTCUT,
            onAction: () => openTaskInTodoist(duplicateCheck.record.taskId),
          };
        }
        return;
      }

      await createAndConfirmTask(action, fingerprint, {
        autoCreateLabels,
        shouldCloseMainWindow,
        toast,
      });
    } catch (error) {
      await showCaptureFailure("Unable to create task", error, shouldCloseMainWindow);
    } finally {
      releaseLockFile(lockPath, lockToken);
    }
  });

  try {
    await runAuthorized(undefined);
  } catch (error) {
    await showCaptureFailure("Unable to connect to Todoist", error, shouldCloseMainWindow);
  }
}
