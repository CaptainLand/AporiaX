import { access, rename, stat, statfs, unlink } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { clearContextMemo, loadBytes } from "./context-chunks.js";

const EPHEMERAL_EVENT_TYPES = Object.freeze([
  "response.delta",
  "response.progress",
  "response.activity",
  "response.reset",
  "tool.progress",
  "subagent.tool.progress",
  "subagent.progress",
  "subagent.response.progress",
  "process.output",
]);

const DEFAULT_COMPLETED_CONTEXT_GRACE_MS = 15 * 60 * 1000;
const DEFAULT_RETAIN_UNACKNOWLEDGED_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_RETAIN_OPERATIONS_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_RETAIN_EVENTS_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_RETAIN_RESULTS_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_RETAINED_EVENT_RUNS = 200;
const DEFAULT_MAX_RETAINED_RESULTS = 500;
const DEFAULT_REBUILD_MIN_FREE_BYTES = 32 * 1024 * 1024;
const DEFAULT_REBUILD_FREE_RATIO = 0.25;
const DEFAULT_REBUILD_FORCE_FREE_BYTES = 128 * 1024 * 1024;
const MIN_REBUILD_FREE_DISK_BYTES = 128 * 1024 * 1024;
const REBUILD_DISK_MARGIN_BYTES = 64 * 1024 * 1024;

function quotedSqlPath(filePath) {
  return `'${String(filePath).replaceAll("'", "''")}'`;
}

function collectLiveChunkHashes(database) {
  const live = new Set();
  const contexts = database.prepare("SELECT format, payload FROM run_contexts").all();
  for (const row of contexts) {
    if (row.format === "json-gzip") continue;
    const raw = gunzipSync(row.payload, { maxOutputLength: 16_000_000 });
    const parsed = JSON.parse(raw.toString("utf8"));
    if (row.format === "chunks-manifest-v2") {
      if (!Array.isArray(parsed?.hashes)) throw new Error("UNEXPECTED_CHUNK_MANIFEST_V2");
      for (const hash of parsed.hashes) {
        if (typeof hash !== "string" || !hash) throw new Error("INVALID_CHUNK_HASH");
        live.add(hash);
      }
      const inner = JSON.parse(loadBytes(database, parsed).toString("utf8"));
      if (!Array.isArray(inner?.strings)) throw new Error("UNEXPECTED_INNER_CHUNK_MANIFEST");
      for (const entry of inner.strings) {
        for (const hash of entry?.hashes || []) {
          if (typeof hash === "string" && hash) live.add(hash);
        }
      }
    } else if (row.format === "chunks-v1") {
      if (!Array.isArray(parsed?.strings)) throw new Error("UNEXPECTED_CHUNK_MANIFEST_V1");
      for (const entry of parsed.strings) {
        for (const hash of entry?.hashes || []) {
          if (typeof hash === "string" && hash) live.add(hash);
        }
      }
    } else {
      throw new Error(`UNKNOWN_CONTEXT_FORMAT:${row.format}`);
    }
  }
  const evidences = database.prepare("SELECT manifest FROM run_evidence").all();
  for (const row of evidences) {
    const manifest = JSON.parse(row.manifest);
    if (!Array.isArray(manifest?.hashes)) throw new Error("UNEXPECTED_EVIDENCE_MANIFEST");
    for (const hash of manifest.hashes) {
      if (typeof hash === "string" && hash) live.add(hash);
    }
  }
  return live;
}

function collectProtectedRunIds(database, keepRunIds = [], unacknowledgedCutoff = null) {
  const seeds = new Set(
    (Array.isArray(keepRunIds) ? keepRunIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean),
  );
  const rows = unacknowledgedCutoff
    ? database
        .prepare(
          `SELECT run_id FROM runs
           WHERE COALESCE(updated_at, started_at) > ?
             AND (
               status IN ('running', 'paused')
               OR (status IN ('failed', 'interrupted', 'blocked', 'partial', 'needs_input')
                   AND recovered_at IS NULL AND resumed_by_run_id = ''
                   AND (EXISTS (SELECT 1 FROM run_checkpoints WHERE run_checkpoints.run_id = runs.run_id)
                        OR EXISTS (SELECT 1 FROM run_operations WHERE run_operations.run_id = runs.run_id)))
             )`,
        )
        .all(unacknowledgedCutoff)
    : database
        .prepare(
          `SELECT run_id FROM runs
           WHERE status IN ('running', 'paused')
              OR (status IN ('failed', 'interrupted', 'blocked', 'partial', 'needs_input')
                  AND recovered_at IS NULL AND resumed_by_run_id = ''
                  AND (EXISTS (SELECT 1 FROM run_checkpoints WHERE run_checkpoints.run_id = runs.run_id)
                       OR EXISTS (SELECT 1 FROM run_operations WHERE run_operations.run_id = runs.run_id)))`,
        )
        .all();
  for (const row of rows) seeds.add(row.run_id);
  if (!seeds.size) return seeds;
  const seedJson = JSON.stringify([...seeds]);
  const lineageRows = database
    .prepare(
      `WITH RECURSIVE protected(run_id, parent_id, depth) AS (
         SELECT r.run_id, r.recovery_of_run_id, 0
         FROM runs r
         WHERE r.run_id IN (SELECT value FROM json_each(?))
         UNION ALL
         SELECT parent.run_id, parent.recovery_of_run_id, p.depth + 1
         FROM runs parent
         JOIN protected p ON parent.run_id = p.parent_id
         WHERE p.parent_id != '' AND p.depth < 100
       )
       SELECT DISTINCT run_id FROM protected`,
    )
    .all(seedJson);
  for (const row of lineageRows) seeds.add(row.run_id);
  return seeds;
}

function databasePageMetrics(database) {
  const pageSize = Number(database.prepare("PRAGMA page_size").get()?.page_size || 4096);
  const pageCount = Number(database.prepare("PRAGMA page_count").get()?.page_count || 0);
  const freelistCount = Number(database.prepare("PRAGMA freelist_count").get()?.freelist_count || 0);
  const autoVacuum = Number(database.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum || 0);
  const totalBytes = pageCount * pageSize;
  const freelistBytes = freelistCount * pageSize;
  const liveBytes = Math.max(0, pageCount - freelistCount) * pageSize;
  return { pageSize, pageCount, freelistCount, autoVacuum, totalBytes, freelistBytes, liveBytes };
}

export function pruneRunJournalDatabase(database, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const completedContextGraceMs = Number.isFinite(options.completedContextGraceMs)
    ? Math.max(0, options.completedContextGraceMs)
    : DEFAULT_COMPLETED_CONTEXT_GRACE_MS;
  const retainOperationsMs = Number.isFinite(options.retainOperationsMs)
    ? Math.max(0, options.retainOperationsMs)
    : DEFAULT_RETAIN_OPERATIONS_MS;
  const retainUnacknowledgedMs = Number.isFinite(options.retainUnacknowledgedMs)
    ? Math.max(0, options.retainUnacknowledgedMs)
    : DEFAULT_RETAIN_UNACKNOWLEDGED_MS;
  const retainEventsMs = Number.isFinite(options.retainEventsMs)
    ? Math.max(0, options.retainEventsMs)
    : DEFAULT_RETAIN_EVENTS_MS;
  const retainResultsMs = Number.isFinite(options.retainResultsMs)
    ? Math.max(0, options.retainResultsMs)
    : DEFAULT_RETAIN_RESULTS_MS;
  const maxRetainedEventRuns = Number.isFinite(options.maxRetainedEventRuns)
    ? Math.max(1, Math.floor(options.maxRetainedEventRuns))
    : DEFAULT_MAX_RETAINED_EVENT_RUNS;
  const maxRetainedResults = Number.isFinite(options.maxRetainedResults)
    ? Math.max(1, Math.floor(options.maxRetainedResults))
    : DEFAULT_MAX_RETAINED_RESULTS;
  const unacknowledgedCutoff = new Date(now - retainUnacknowledgedMs).toISOString();
  const protectedIds = collectProtectedRunIds(database, options.keepRunIds, unacknowledgedCutoff);
  const protectedJson = JSON.stringify([...protectedIds]);
  const contextCutoff = new Date(now - completedContextGraceMs).toISOString();
  const operationsCutoff = new Date(now - retainOperationsMs).toISOString();
  const eventsCutoff = new Date(now - retainEventsMs).toISOString();
  const resultsCutoff = new Date(now - retainResultsMs).toISOString();
  const ephemeralTypesJson = JSON.stringify(EPHEMERAL_EVENT_TYPES);

  const stats = {
    protectedRuns: protectedIds.size,
    deletedEphemeralEvents: 0,
    deletedOldEvents: 0,
    deletedContexts: 0,
    deletedEvidence: 0,
    deletedCheckpoints: 0,
    deletedOperations: 0,
    deletedOldResults: 0,
    deletedOldClarifications: 0,
    deletedOrphanChunks: 0,
    chunkGcSkipped: false,
    incrementalVacuumRan: false,
  };

  database.exec("BEGIN IMMEDIATE");
  try {
    // 1. Delete high-frequency ephemeral streaming/progress events for non-protected runs.
    stats.deletedEphemeralEvents = Number(
      database
        .prepare(
          `DELETE FROM run_events
           WHERE type IN (SELECT value FROM json_each(?))
             AND run_id NOT IN (SELECT value FROM json_each(?))
             AND run_id IN (
               SELECT run_id FROM runs
               WHERE status = 'completed'
                  OR resumed_by_run_id != ''
                  OR recovered_at IS NOT NULL
                  OR COALESCE(updated_at, started_at) <= ?
             )`,
        )
        .run(ephemeralTypesJson, protectedJson, unacknowledgedCutoff)?.changes || 0,
    );

    // 2. Prune recovery-only payloads for completed/superseded runs outside the grace window,
    //    plus abandoned non-completed runs past the unacknowledged retention TTL.
    const pruneRecoveryWhere = `
      run_id NOT IN (SELECT value FROM json_each(?))
      AND run_id IN (
        SELECT run_id FROM runs
        WHERE (status = 'completed' AND COALESCE(completed_at, updated_at, started_at) <= ?)
           OR ((resumed_by_run_id != '' OR recovered_at IS NOT NULL) AND COALESCE(updated_at, started_at) <= ?)
           OR COALESCE(updated_at, started_at) <= ?
      )`;

    stats.deletedContexts = Number(
      database.prepare(`DELETE FROM run_contexts WHERE ${pruneRecoveryWhere}`).run(protectedJson, contextCutoff, contextCutoff, unacknowledgedCutoff)?.changes || 0,
    );
    stats.deletedEvidence = Number(
      database.prepare(`DELETE FROM run_evidence WHERE ${pruneRecoveryWhere}`).run(protectedJson, contextCutoff, contextCutoff, unacknowledgedCutoff)?.changes || 0,
    );
    stats.deletedCheckpoints = Number(
      database.prepare(`DELETE FROM run_checkpoints WHERE ${pruneRecoveryWhere}`).run(protectedJson, contextCutoff, contextCutoff, unacknowledgedCutoff)?.changes || 0,
    );

    // 3. Prune old operation audit rows for ancient non-protected runs.
    stats.deletedOperations = Number(
      database
        .prepare(
          `DELETE FROM run_operations
           WHERE run_id NOT IN (SELECT value FROM json_each(?))
             AND run_id IN (
               SELECT run_id FROM runs
               WHERE COALESCE(completed_at, updated_at, started_at) <= ?
             )`,
        )
        .run(protectedJson, operationsCutoff)?.changes || 0,
    );

    // 4. Trim bulky events on ancient runs beyond retention window/count,
    //    preserving model-usage attempt events and terminal run.finished records.
    stats.deletedOldEvents = Number(
      database
        .prepare(
          `DELETE FROM run_events
           WHERE type NOT IN ('run.finished', 'response.attempt.completed', 'subagent.response.attempt.completed')
             AND run_id NOT IN (SELECT value FROM json_each(?))
             AND run_id IN (
               SELECT run_id FROM runs
               WHERE (
                 COALESCE(completed_at, updated_at, started_at) <= ?
                 OR (
                   status = 'completed'
                   AND EXISTS (SELECT 1 FROM run_results rr WHERE rr.run_id = runs.run_id)
                   AND run_id NOT IN (
                     SELECT run_id FROM runs
                     WHERE status = 'completed'
                     ORDER BY COALESCE(completed_at, updated_at, started_at) DESC
                     LIMIT ?
                   )
                 )
               )
             )`,
        )
        .run(protectedJson, eventsCutoff, maxRetainedEventRuns)?.changes || 0,
    );

    // 4b. Prune ancient run_results (up to 2 MB each) beyond retention window AND count cap,
    //     never deleting protected runs or recent results.
    stats.deletedOldResults = Number(
      database
        .prepare(
          `DELETE FROM run_results
           WHERE run_id NOT IN (SELECT value FROM json_each(?))
             AND completed_at <= ?
             AND run_id NOT IN (
               SELECT run_id FROM run_results
               ORDER BY completed_at DESC
               LIMIT ?
             )`,
        )
        .run(protectedJson, resultsCutoff, maxRetainedResults)?.changes || 0,
    );

    // 4c. Prune orphaned user_clarifications when no active checkpoint references that scope key.
    stats.deletedOldClarifications = Number(
      database
        .prepare(
          `DELETE FROM user_clarifications
           WHERE scope_key NOT IN (
             SELECT json_extract(payload_json, '$.agents.clarification.key')
             FROM run_checkpoints
             WHERE json_valid(payload_json)
               AND json_extract(payload_json, '$.agents.clarification.key') IS NOT NULL
           )
           AND NOT EXISTS (SELECT 1 FROM run_checkpoints WHERE NOT json_valid(payload_json))
           AND json_valid(payload_json)
           AND COALESCE(json_extract(payload_json, '$.retentionUpdatedAt'),
               json_extract(payload_json, '$.questions[#-1].createdAt')) <= ?`,
        )
        .run(unacknowledgedCutoff)?.changes || 0,
    );

    // 5. Mark-and-sweep GC for orphan context_chunks (often 85%-98% of bloated DBs).
    const chunkCount = Number(database.prepare("SELECT COUNT(*) AS count FROM context_chunks").get()?.count || 0);
    if (chunkCount > 0) {
      let liveHashes = null;
      try {
        liveHashes = collectLiveChunkHashes(database);
      } catch (error) {
        stats.chunkGcSkipped = true;
        stats.chunkGcReason = String(error?.message || "").startsWith("UNKNOWN_CONTEXT_FORMAT")
          ? "unknown-format" : "corrupt-or-missing-context";
        console.warn("[run-store] context chunk cleanup skipped:", stats.chunkGcReason);
      }
      if (liveHashes) {
        if (liveHashes.size === 0) {
          stats.deletedOrphanChunks = Number(database.prepare("DELETE FROM context_chunks").run()?.changes || 0);
        } else {
          database.exec("CREATE TEMP TABLE IF NOT EXISTS _aporia_live_chunks (hash TEXT PRIMARY KEY)");
          database.exec("DELETE FROM _aporia_live_chunks");
          const insertLive = database.prepare("INSERT OR IGNORE INTO _aporia_live_chunks(hash) VALUES (?)");
          for (const hash of liveHashes) insertLive.run(hash);
          stats.deletedOrphanChunks = Number(
            database.prepare("DELETE FROM context_chunks WHERE hash NOT IN (SELECT hash FROM _aporia_live_chunks)").run()?.changes || 0,
          );
          database.exec("DROP TABLE IF EXISTS _aporia_live_chunks");
        }
        if (stats.deletedOrphanChunks > 0) clearContextMemo(database);
      }
    }

    database.exec("COMMIT");
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch {}
    throw error;
  }

  const metrics = databasePageMetrics(database);
  if (metrics.autoVacuum === 2 && metrics.freelistCount > 0) {
    database.exec("PRAGMA incremental_vacuum;");
    stats.incrementalVacuumRan = true;
  }
  const anyDeleted =
    stats.deletedEphemeralEvents > 0 ||
    stats.deletedOldEvents > 0 ||
    stats.deletedContexts > 0 ||
    stats.deletedEvidence > 0 ||
    stats.deletedCheckpoints > 0 ||
    stats.deletedOperations > 0 ||
    stats.deletedOldResults > 0 ||
    stats.deletedOldClarifications > 0 ||
    stats.deletedOrphanChunks > 0 ||
    stats.incrementalVacuumRan;
  if (anyDeleted) {
    try { database.exec("PRAGMA wal_checkpoint(TRUNCATE);"); } catch {}
  }

  return { ...stats, metrics: databasePageMetrics(database) };
}

export function shouldRebuildLegacyDatabase(metrics, options = {}) {
  if (!metrics || metrics.autoVacuum === 2) return false;
  const minFreeBytes = Number.isFinite(options.rebuildMinFreeBytes)
    ? Math.max(0, options.rebuildMinFreeBytes)
    : DEFAULT_REBUILD_MIN_FREE_BYTES;
  const minFreeRatio = Number.isFinite(options.rebuildFreeRatio)
    ? Math.max(0, Math.min(1, options.rebuildFreeRatio))
    : DEFAULT_REBUILD_FREE_RATIO;
  const forceFreeBytes = Number.isFinite(options.rebuildForceFreeBytes)
    ? Math.max(0, options.rebuildForceFreeBytes)
    : DEFAULT_REBUILD_FORCE_FREE_BYTES;
  if (metrics.freelistBytes < minFreeBytes) return false;
  if (metrics.freelistBytes >= forceFreeBytes) return true;
  return metrics.totalBytes > 0 && metrics.freelistBytes / metrics.totalBytes >= minFreeRatio;
}

const REBUILD_TABLES = Object.freeze([
  { name: "event_store_meta", columns: "key, value, updated_at" },
  {
    name: "runs",
    columns:
      "run_id, version, task_id, assistant_id, source_user_id, prompt, workspace_path, provider_id, model_id, recovery_of_run_id, status, started_at, updated_at, completed_at, last_event_type, resumed_by_run_id, resumed_at, recovered_at",
  },
  { name: "run_events", columns: "sequence, run_id, at, type, payload_json" },
  { name: "run_checkpoints", columns: "run_id, updated_at, payload_json" },
  { name: "run_operations", columns: "operation_id, run_id, tool, state, updated_at, payload_json" },
  { name: "run_contexts", columns: "run_id, scope_id, updated_at, checksum, payload, format" },
  { name: "user_clarifications", columns: "scope_key, revision, payload_json" },
  { name: "run_results", columns: "run_id, completed_at, payload_json" },
  { name: "context_chunks", columns: "hash, bytes, payload" },
  { name: "run_evidence", columns: "id, run_id, manifest, created_at, checksum, bytes" },
]);

async function unlinkQuiet(filePath) {
  try { await unlink(filePath); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
}

async function fileExists(filePath) {
  try { await access(filePath); return true; }
  catch { return false; }
}

export async function recoverInterruptedRebuildFiles(dbPath) {
  const backupPath = `${dbPath}.bak`;
  const compactPath = `${dbPath}.compact`;
  const hasMain = await fileExists(dbPath);
  const hasBak = await fileExists(backupPath);
  if (!hasMain && hasBak) {
    await rename(backupPath, dbPath);
  }
  await unlinkQuiet(compactPath);
  await unlinkQuiet(`${compactPath}-wal`);
  await unlinkQuiet(`${compactPath}-shm`);
}

// Low-disk-space copy-rebuild for legacy auto_vacuum=NONE bloated databases.
// Needs only ~1.5x liveBytes + 64 MiB free space (NOT 2x the bloated file size).
export async function rebuildRunJournalDatabase({
  dataDirectory,
  dbPath,
  initializeSchema,
  liveBytes = 0,
  minFreeDiskBytes = MIN_REBUILD_FREE_DISK_BYTES,
}) {
  const compactPath = `${dbPath}.compact`;
  const backupPath = `${dbPath}.bak`;
  const beforeBytes = (await stat(dbPath).catch(() => null))?.size || 0;

  try {
    const fsStats = await statfs(dataDirectory);
    const availableBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
    const requiredBytes = Math.max(minFreeDiskBytes, Math.ceil(liveBytes * 1.5) + REBUILD_DISK_MARGIN_BYTES);
    if (Number.isFinite(availableBytes) && availableBytes < requiredBytes) {
      return { rebuilt: false, reason: "insufficient-disk-space", beforeBytes, afterBytes: beforeBytes, availableBytes, requiredBytes };
    }
  } catch {
    // If statfs is unavailable on a virtual filesystem, proceed cautiously.
  }

  await unlinkQuiet(compactPath);
  await unlinkQuiet(`${compactPath}-wal`);
  await unlinkQuiet(`${compactPath}-shm`);
  await unlinkQuiet(backupPath);

  const target = new DatabaseSync(compactPath);
  let attached = false;
  try {
    initializeSchema(target);
    target.exec("PRAGMA foreign_keys = OFF;");
    target.exec(`ATTACH DATABASE ${quotedSqlPath(dbPath)} AS src;`);
    attached = true;
    target.exec("BEGIN IMMEDIATE");
    try {
      for (const table of REBUILD_TABLES) {
        target.exec(`INSERT INTO main.${table.name} (${table.columns}) SELECT ${table.columns} FROM src.${table.name};`);
      }
      const maxSeq = Number(target.prepare("SELECT COALESCE(MAX(sequence), 0) AS seq FROM main.run_events").get()?.seq || 0);
      if (maxSeq > 0) {
        target.prepare("DELETE FROM main.sqlite_sequence WHERE name = 'run_events'").run();
        target.prepare("INSERT INTO main.sqlite_sequence (name, seq) VALUES ('run_events', ?)").run(maxSeq);
      }
      for (const table of REBUILD_TABLES) {
        const srcCount = Number(target.prepare(`SELECT COUNT(*) AS count FROM src.${table.name}`).get()?.count || 0);
        const dstCount = Number(target.prepare(`SELECT COUNT(*) AS count FROM main.${table.name}`).get()?.count || 0);
        if (srcCount !== dstCount) {
          throw new Error(`REBUILD_COUNT_MISMATCH:${table.name}:${srcCount}!=${dstCount}`);
        }
      }
      target.exec("COMMIT");
    } catch (error) {
      try { target.exec("ROLLBACK"); } catch {}
      throw error;
    }
    target.exec("DETACH DATABASE src;");
    attached = false;
    target.exec("PRAGMA foreign_keys = ON;");
    const integrity = target.prepare("PRAGMA integrity_check(1)").get()?.integrity_check;
    if (integrity !== "ok") throw new Error(`REBUILD_INTEGRITY_FAILED:${integrity}`);
    const fkErrors = target.prepare("PRAGMA foreign_key_check").all();
    if (fkErrors.length > 0) throw new Error(`REBUILD_FOREIGN_KEY_FAILED:${fkErrors.length}`);
    try { target.exec("PRAGMA wal_checkpoint(TRUNCATE);"); } catch {}
    target.close();
  } catch (error) {
    try { if (attached) target.exec("DETACH DATABASE src;"); } catch {}
    try { target.close(); } catch {}
    await unlinkQuiet(compactPath).catch(() => {});
    await unlinkQuiet(`${compactPath}-wal`).catch(() => {});
    await unlinkQuiet(`${compactPath}-shm`).catch(() => {});
    throw error;
  }

  await unlinkQuiet(`${dbPath}-wal`).catch(() => {});
  await unlinkQuiet(`${dbPath}-shm`).catch(() => {});
  await rename(dbPath, backupPath);
  try {
    await rename(compactPath, dbPath);
  } catch (error) {
    await rename(backupPath, dbPath).catch(() => {});
    throw error;
  }
  await unlinkQuiet(`${compactPath}-wal`).catch(() => {});
  await unlinkQuiet(`${compactPath}-shm`).catch(() => {});
  await unlinkQuiet(backupPath).catch(() => {});

  const afterBytes = (await stat(dbPath).catch(() => null))?.size || 0;
  return { rebuilt: true, beforeBytes, afterBytes, savedBytes: Math.max(0, beforeBytes - afterBytes) };
}
