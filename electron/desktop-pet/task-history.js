import { basename } from "node:path";
import { readRecentDesktopTaskRuns } from "../run-store.js";
import { readIndexedDesktopTaskIds } from "../task-history-store.js";
import { PET_TERMINAL_STATUSES, sanitizePetTaskSummary } from "../../shared/desktop-pet-task-context.js";

export async function readRecentPetTaskHistory(dataDirectory, scope, signal) {
  const taskIds = await readIndexedDesktopTaskIds(dataDirectory);
  signal?.throwIfAborted();
  if (!taskIds) return null;
  const rows = await readRecentDesktopTaskRuns(dataDirectory, taskIds,
    scope === "completed" ? ["completed"] : PET_TERMINAL_STATUSES);
  signal?.throwIfAborted();
  return rows.map(row => sanitizePetTaskSummary({ ...row, project: basename(row.workspacePath || "") }));
}
