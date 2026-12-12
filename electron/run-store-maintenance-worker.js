import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { initializeRunStoreSchema } from "./run-store.js";
import {
  pruneRunJournalDatabase,
  recoverInterruptedRebuildFiles,
  rebuildRunJournalDatabase,
  shouldRebuildLegacyDatabase,
} from "./run-store-maintenance.js";

async function run() {
  const { dataDirectory, dbPath, options = {} } = workerData || {};
  await recoverInterruptedRebuildFiles(dbPath);
  const database = new DatabaseSync(dbPath);
  let closed = false;
  const closeOnce = () => {
    if (closed) return;
    closed = true;
    try { database.close(); } catch {}
  };
  try {
    initializeRunStoreSchema(database);
    const pruned = pruneRunJournalDatabase(database, options);
    let rebuild = null;
    if (options.allowRebuild !== false && shouldRebuildLegacyDatabase(pruned.metrics, options)) {
      try { database.exec("PRAGMA wal_checkpoint(TRUNCATE);"); } catch {}
      closeOnce();
      rebuild = await rebuildRunJournalDatabase({
        dataDirectory,
        dbPath,
        initializeSchema: initializeRunStoreSchema,
        liveBytes: pruned.metrics.liveBytes,
        minFreeDiskBytes: options.minFreeDiskBytes,
      });
    } else {
      closeOnce();
    }
    parentPort?.postMessage({ ok: true, result: { ...pruned, rebuild } });
  } catch (error) {
    closeOnce();
    parentPort?.postMessage({
      ok: false,
      error: {
        name: error?.name || "Error",
        message: String(error?.message || error || "Maintenance worker failed"),
        ...(error?.code ? { code: error.code } : {}),
      },
    });
  }
}

void run();
