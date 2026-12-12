import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sweepDiskRetention } from '../electron/storage/disk-retention.js';
import { beginRunJournal, closeRunJournalStore, finishRunJournal, maintainRunJournalStore,
  readRecentDesktopTaskRuns, saveRunContext, saveRunCheckpoint, writeClarificationLedger,
  readClarificationLedger } from '../electron/run-store.js';
import { createControlStore } from '../electron/control/store.js';
import { createDesktopPetChatStore } from '../electron/desktop-pet/chat-store.js';
import { prepareControlWorkspace, finalizeControlWorkspace } from '../electron/control/workspaces.js';
import { prepareTemporaryWorkspace } from '../electron/side-chat/temporary-workspace.js';
import { encodeUnderstanding } from '../electron/project-understanding.js';

const day = 86400000;
async function scratch(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'aporiax-audit-'));
  t.after(async () => {
    await closeRunJournalStore(root);
    assert.equal(dirname(await realpath(root)), parent);
    assert.match(basename(root), /^aporiax-audit-[\w-]{6}$/);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}
async function put(path, data) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof data === 'string' ? data : JSON.stringify(data));
  return path;
}

test('D1,3,4,8: only expired, identifiable, unreferenced artifacts are collected', async t => {
  const root = await scratch(t), now = Date.now() + 32 * day;
  const sweep = () => sweepDiskRetention({ userData:root, tempDir:root, now });
  const store = join(root,'aporiax-store'), live = 'a'.repeat(64), dead = 'b'.repeat(64);
  const task = await put(join(store,'tasks','x.json'), '{');
  const version = hash => join(root,'workspace-recovery','file-versions-v1',live,dead,hash+'.bin');
  for (const hash of [live,dead]) {
    await put(join(store,'blobs',hash), 'blob');
    await put(version(hash), 'file');
  }
  const first = await sweep();
  assert(first.taskHistory.blobGcSkipped);
  assert(existsSync(version(dead)) && existsSync(join(store,'blobs',dead)));
  await put(task, { id:'x', nested:[{ sha256:live }] });
  await put(join(store,'deleted','old.1.json'), { id:'old' });
  const sandbox = name => join(root,'aporiax-local-sandbox',name,'recovery.json');
  await put(sandbox('123-abcdef'), { state:'recovery-required', reason:'timeout' });
  await put(sandbox('123-ghijkl'), { state:'recovery-required', reason:'merge-conflict' });
  const merge = state => join(root,'file-recovery','merge-recovery-'+state,'manifest.json');
  for (const status of ['committed','pending']) await put(merge(status),{status});
  const shot = await put(join(root,'aporiax-browser','capture.png'),'synthetic');
  const other = await put(join(root,'aporiax-browser','not-a-file.png','keep'),'data');
  const result = await sweep();
  assert.equal(result.taskHistory.removedDeletedTasks,1);
  for (const path of [version(live),join(store,'blobs',live),sandbox('123-ghijkl'),merge('pending'),other])
    assert(existsSync(path),path);
  for (const path of [version(dead),join(store,'blobs',dead),sandbox('123-abcdef'),merge('committed'),shot])
    assert(!existsSync(path),path);
});

test('D2,6,7,10: maintenance worker and read gate, expired vs protected ledgers', async t => {
  const root = await scratch(t), old = 'a'.repeat(64), held = 'b'.repeat(64);
  await beginRunJournal(root,{runId:'done',taskId:'task',prompt:'finished'});
  await finishRunJournal(root,'done',{status:'completed',content:'ok'});
  for (const [runId,key] of [['abandoned',old],['kept',held]]) {
    await beginRunJournal(root,{runId,taskId:runId,prompt:'paused',status:'paused'});
    await saveRunContext(root,runId,runId,{kind:'main',messages:[]});
    await saveRunCheckpoint(root,runId,{scopeId:'clarification',key});
    await writeClarificationLedger(root,key,{revision:1,questions:[]},0);
  }
  const order = [];
  const job = maintainRunJournalStore(root,{now:Date.now()+35*day,keepRunIds:['kept'],allowRebuild:false})
    .then(value => { order.push('done'); return value; });
  const read = readRecentDesktopTaskRuns(root,['task'],['completed']).then(rows => {order.push('read');return rows;});
  const [stats,rows] = await Promise.all([job,read]);
  assert(stats.executedInWorker);
  assert.deepEqual(order,['done','read']);
  assert.equal(rows[0].result,'ok');
  assert.equal(stats.deletedContexts,1);
  assert.equal(await readClarificationLedger(root,old),null);
  assert.equal((await readClarificationLedger(root,held)).revision,1);
  const pet = createDesktopPetChatStore(()=>root);
  await pet.save({messages:Array.from({length:540},(_,i)=>({content:String(i)}))});
  const saved = await pet.load();
  assert.equal(saved.messages.length,500);
  assert.equal(saved.messages.at(-1).content,'539');
  const db = new DatabaseSync(join(root,'aporiax-runs.sqlite3'),{readOnly:true});
  try { assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal'); }
  finally { db.close(); }
});

test('D5,9,11: release complete baselines only, retain modified forks and active control runs', async t => {
  const root = await scratch(t), source = join(root,'project'), dataDirectory = join(root,'data');
  await put(join(source,'a.txt'),'one');
  const handle = await prepareControlWorkspace({sourcePath:source,dataDirectory,runId:'sample',writable:true});
  await put(join(handle.workspacePath,'a.txt'),'two');
  const result = await finalizeControlWorkspace(handle,{status:'completed'},{releaseBaseline:true});
  assert.equal(result.workspaceChanges.length,1);
  assert(!existsSync(handle.baselineRoot));
  assert.equal(await readFile(join(source,'a.txt'),'utf8'),'one');
  const fork = () => prepareTemporaryWorkspace({workspacePath:source,dataDirectory,writable:true});
  const untouched = await fork(), edited = await fork();
  await put(join(edited.workspacePath,'a.txt'),'pending');
  const stats = await sweepDiskRetention({ userData:dataDirectory, tempDir:root, now:Date.now()+3*day });
  assert.equal(stats.tempWorkspaces,1);
  assert(!existsSync(untouched.workspacePath));
  assert(existsSync(edited.workspacePath));
  const control = await createControlStore(join(root,'controller'));
  try {
    for (const status of ['completed','running']) control.insertRun({runId:status,clientId:'client',status,createdAt:'2025-01-01T00:00:00.000Z'},status,status);
    assert.equal(control.prune().deletedRuns,1);
    assert.equal(control.run('running').status,'running');
  } finally { control.close(); }
});

test('D14: compact earlier snapshots, retain reversible facts and the latest ten originals', () => {
  const fact = {text:'repeated'.repeat(256)};
  const data = {revisions:Array.from({length:80},(_,i)=>({id:i,snapshot:[fact]}))};
  const packed = encodeUnderstanding(data), decoded = JSON.parse(packed);
  assert(packed.length < JSON.stringify(data).length * .25);
  assert.equal(decoded.revisions.filter(r=>r.snapshot).length,10);
  assert.deepEqual(decoded.factPool[decoded.revisions[0].snapshotIds[0]],fact);
});

test('Safety guards: retain unapplied control workspaces, run-journal-only versions, future schemas, and unknown backups', async t => {
  const root = await scratch(t), now = Date.now() + 40 * day;
  const store = join(root, 'aporiax-store');
  const journalOnlyHash = 'c'.repeat(64);
  const deadHash = 'd'.repeat(64);

  // 1. Version held ONLY by aporiax-runs.sqlite3 (not in tasks/*.json) must survive.
  await put(join(store, 'tasks', 't1.json'), { id: 't1', messages: [] });
  const journalVersion = join(root, 'workspace-recovery', 'file-versions-v1', journalOnlyHash, deadHash, journalOnlyHash + '.bin');
  const deadVersion = join(root, 'workspace-recovery', 'file-versions-v1', deadHash, deadHash, deadHash + '.bin');
  await put(journalVersion, 'held-by-run-log');
  await put(deadVersion, 'truly-unreferenced');
  await beginRunJournal(root, { runId: 'r-hold', taskId: 't1', prompt: 'hold' });
  await saveRunCheckpoint(root, 'r-hold', { scopeId: 'anchor', versionHash: journalOnlyHash });
  await closeRunJournalStore(root);

  // 2. Unapplied old control workspace with pending changes must survive; unidentifiable backup must survive.
  const source = join(root, 'repo');
  await put(join(source, 'src.txt'), 'v1');
  const unapplied = await prepareControlWorkspace({ sourcePath: source, dataDirectory: join(root, 'local-control'), runId: 'unapplied-1', writable: true });
  await put(join(unapplied.workspacePath, 'src.txt'), 'v2-pending');
  await finalizeControlWorkspace(unapplied, { status: 'completed' }, { releaseBaseline: true });

  const applied = await prepareControlWorkspace({ sourcePath: source, dataDirectory: join(root, 'local-control'), runId: 'applied-1', writable: true });
  await put(join(applied.workspacePath, 'src.txt'), 'v2-applied');
  await finalizeControlWorkspace(applied, { status: 'completed' }, { releaseBaseline: true });
  const appliedManifestPath = join(applied.workspacePath, '.aporiax-control-output', 'manifest.json');
  const appliedManifest = JSON.parse(await readFile(appliedManifestPath, 'utf8'));
  await put(appliedManifestPath, { ...appliedManifest, applied: true });

  const unknownMerge = await put(join(root, 'workspace-recovery', 'merge-recovery-unknown', 'note.txt'), 'keep');
  const unknownSandbox = await put(join(root, 'aporiax-local-sandbox', '999-zzzzzz', 'mystery.txt'), 'keep');

  const res1 = await sweepDiskRetention({ userData: root, tempDir: root, now });
  assert.equal(res1.taskHistory.blobGcSkipped, false);
  assert(existsSync(journalVersion), 'file version referenced only by run journal must be retained');
  assert(!existsSync(deadVersion), 'truly unreferenced expired file version should be removed');
  assert(existsSync(dirname(unapplied.workspacePath)), 'unapplied control workspace with pending changes must be retained');
  assert(!existsSync(dirname(applied.workspacePath)), 'applied expired control workspace can be reclaimed');
  assert(existsSync(unknownMerge), 'unidentifiable recovery backup without valid manifest must be retained');
  assert(existsSync(unknownSandbox), 'unidentifiable sandbox without recovery.json must be retained');

  // 3. Future schema version in task JSON must abort blob/version GC conservatively.
  const futureBlob = await put(join(store, 'blobs', deadHash), 'future-blob');
  await put(join(store, 'tasks', 'future.json'), { id: 'future', schemaVersion: 99, payload: {} });
  const res2 = await sweepDiskRetention({ userData: root, tempDir: root, now });
  assert.equal(res2.taskHistory.blobGcSkipped, true);
  assert(existsSync(futureBlob), 'future task schema must prevent blob GC');
});
