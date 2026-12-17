import { Clipboard, closeMainWindow, LocalStorage, open, popToRoot, showHUD, showToast, Toast } from "@raycast/api";
import { showFailureToast } from "@raycast/utils";

import { addLabel, addTask, getTask, quickAddTask } from "../api";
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
  isNotFoundError,
  isTaskClosed,
  parseHistory,
  recordSavedTask,
  SaveAction,
  SavedRecord,
  TaskLiveness,
} from "./quickCapture";
import { getTaskAppUrl, getTaskUrl } from "./tasks";

const TASK_LIVENESS_TIMEOUT_MS = 5_000;

const inFlightFingerprints = new Set<string>();

export type QuickCapturePreferences = {
  shouldCloseMainWindow?: boolean;
  autoCreateLabels?: boolean;
};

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

async function checkTaskLiveness(taskId: string): Promise<TaskLiveness> {
  try {
    const task = await getTask(taskId, { timeout: TASK_LIVENESS_TIMEOUT_MS });
    return isTaskClosed(task) ? "closed" : "open";
  } catch (error) {
    return isNotFoundError(error) ? "closed" : "unknown";
  }
}

async function attachTaskToastActions(toast: Toast, taskId: string): Promise<void> {
  const isInstalled = await isTodoistInstalled();

  toast.primaryAction = {
    title: "Open Task",
    shortcut: { modifiers: ["cmd", "shift"], key: "o" },
    onAction: async () => {
      await open(isInstalled ? getTaskAppUrl(taskId) : getTaskUrl(taskId));
    },
  };

  toast.secondaryAction = {
    title: "Copy Task URL",
    shortcut: { modifiers: ["cmd", "shift"], key: "c" },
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
      const labelsToCreate = extractLabels(action.text);
      if (labelsToCreate.length > 0) {
        await Promise.all(
          labelsToCreate.map(async (label) => addLabel({ name: label }, { data: undefined, setData: () => {} })),
        );
      }
    }

    const task = await quickAddTask({ text: action.text, auto_reminder: true });
    if (!task.id) {
      throw new Error("Todoist did not return a task ID.");
    }

    return {
      id: task.id,
      content: task.content || action.text,
      due: formatDueLabel(task.due),
    };
  }

  const { id } = await addTask(
    {
      content: action.content,
      ...(action.description ? { description: action.description } : {}),
      auto_parse_labels: false,
    },
    { data: undefined, setData: () => {} },
  );

  if (!id) {
    throw new Error("Todoist did not return a task ID.");
  }

  return {
    id,
    content: action.content,
  };
}

export async function runQuickCapture(action: CaptureAction, preferences: QuickCapturePreferences): Promise<void> {
  const shouldCloseMainWindow = Boolean(preferences.shouldCloseMainWindow);
  const autoCreateLabels = Boolean(preferences.autoCreateLabels);

  if (action.kind === "skip") {
    if (shouldCloseMainWindow) {
      await showHUD(`${action.title}: ${action.message}`);
    } else {
      await showToast({
        style: Toast.Style.Failure,
        title: action.title,
        message: action.message,
      });
    }
    return;
  }

  const fingerprint = actionFingerprint(action);
  if (inFlightFingerprints.has(fingerprint)) {
    if (shouldCloseMainWindow) {
      await showHUD("Already saving this task");
    } else {
      await showToast({ style: Toast.Style.Animated, title: "Already saving this task" });
    }
    return;
  }

  inFlightFingerprints.add(fingerprint);

  let toast: Toast | undefined;
  try {
    if (shouldCloseMainWindow) {
      await closeMainWindow();
      await popToRoot({ clearSearchBar: true });
    } else {
      toast = await showToast({ style: Toast.Style.Animated, title: "Creating task" });
    }

    const history = await loadHistory();
    const {
      duplicate,
      history: nextHistoryBase,
      historyChanged,
    } = await findDuplicate(action, history, {
      now: Date.now(),
      checkTaskLiveness,
    });

    if (duplicate) {
      if (shouldCloseMainWindow) {
        await showHUD(`Already Saved: ${duplicate.content}`);
      } else if (toast) {
        toast.style = Toast.Style.Success;
        toast.title = "Already Saved";
        toast.message = duplicate.content;
        await attachTaskToastActions(toast, duplicate.taskId);
      }
      return;
    }

    if (historyChanged) {
      await persistHistory(nextHistoryBase);
    }

    const created = await createTaskFromAction(action, { autoCreateLabels });
    const record: SavedRecord = {
      fingerprint,
      taskId: created.id,
      content: created.content,
      ...(created.due ? { due: created.due } : {}),
      savedAt: Date.now(),
    };

    await persistHistory(recordSavedTask(nextHistoryBase, record));
    refreshMenuBarCommand();

    const message = formatCreatedMessage(record, action);
    if (shouldCloseMainWindow) {
      await showHUD(`Task created: ${message}`);
    } else if (toast) {
      toast.style = Toast.Style.Success;
      toast.title = "Task created";
      toast.message = message;
      await attachTaskToastActions(toast, record.taskId);
    }
  } catch (error) {
    await showFailureToast(error, { title: "Unable to create task" });
  } finally {
    inFlightFingerprints.delete(fingerprint);
  }
}
