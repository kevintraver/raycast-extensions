import { Clipboard, getPreferenceValues } from "@raycast/api";

import { classifyClipboard } from "./helpers/quickCapture";
import { runQuickCapture, showCaptureFailure } from "./helpers/runQuickCapture";

export default async function CreateTaskFromClipboard() {
  const preferences = getPreferenceValues<Preferences.CreateTaskFromClipboard>();

  let clipboard: Clipboard.ReadContent;
  try {
    clipboard = await Clipboard.read();
  } catch (error) {
    await showCaptureFailure("Unable to read clipboard", error, Boolean(preferences.shouldCloseMainWindow));
    return;
  }

  const action = classifyClipboard(clipboard);
  await runQuickCapture(action, preferences);
}
