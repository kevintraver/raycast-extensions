import { Clipboard, getPreferenceValues } from "@raycast/api";
import { showFailureToast } from "@raycast/utils";

import { classifyClipboard } from "./helpers/quickCapture";
import { runQuickCapture } from "./helpers/runQuickCapture";
import { withTodoistApi } from "./helpers/withTodoistApi";

async function CreateTaskFromClipboard() {
  const preferences = getPreferenceValues<Preferences.CreateTaskFromClipboard>();

  let clipboard: Clipboard.ReadContent;
  try {
    clipboard = await Clipboard.read();
  } catch (error) {
    await showFailureToast(error, { title: "Unable to read clipboard" });
    return;
  }

  const action = classifyClipboard(clipboard);
  await runQuickCapture(action, preferences);
}

export default withTodoistApi(CreateTaskFromClipboard);
