import { getPreferenceValues, getSelectedText } from "@raycast/api";

import { CaptureAction, classifySelectedText, classifySelectionError } from "./helpers/quickCapture";
import { runQuickCapture, showCaptureFailure } from "./helpers/runQuickCapture";

export default async function CreateTaskFromSelectedText() {
  const preferences = getPreferenceValues<Preferences.CreateTaskFromSelectedText>();

  let action: CaptureAction;
  try {
    const selectedText = await getSelectedText();
    action = classifySelectedText(selectedText);
  } catch (error) {
    const classified = classifySelectionError(error);
    if (!classified) {
      await showCaptureFailure("Unable to read selected text", error, Boolean(preferences.shouldCloseMainWindow));
      return;
    }
    action = classified;
  }

  await runQuickCapture(action, preferences);
}
