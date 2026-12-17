import { getPreferenceValues, getSelectedText } from "@raycast/api";

import { CaptureAction, classifySelectedText, classifySelectionError } from "./helpers/quickCapture";
import { runQuickCapture } from "./helpers/runQuickCapture";
import { withTodoistApi } from "./helpers/withTodoistApi";

async function CreateTaskFromSelectedText() {
  const preferences = getPreferenceValues<Preferences.CreateTaskFromSelectedText>();

  let action: CaptureAction;
  try {
    const selectedText = await getSelectedText();
    action = classifySelectedText(selectedText);
  } catch (error) {
    action = classifySelectionError(error);
  }

  await runQuickCapture(action, preferences);
}

export default withTodoistApi(CreateTaskFromSelectedText);
