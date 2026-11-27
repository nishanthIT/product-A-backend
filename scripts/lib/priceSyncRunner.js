import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { gtin } from '../../src/services/productBarcodes.js';

export const SUPPLIER_KEYS = ['dhamecha', 'united', 'bestway', 'booker', 'parfetts'];
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (code, message) => Object.assign(new Error(message), { code });
const counterNames = [
  'processed', 'fetched', 'updated', 'unchanged', 'associationsCreated',
  'unitPricesCreated', 'unitPricesUpdated', 'unitPricesUnchanged', 'quantityPricesUpdated',
  'quantityPricesCreated', 'quantityPricesUnchanged', 'priceChanges',
  'historyEntries', 'notFound', 'skipped', 'failures', 'authBlocked',
];
const counters = () => Object.fromEntries(counterNames.map(key => [key, 0]));
const statuses = { synced: 1, not_found: 2, skipped: 3, failed: 4, auth_required: 5 };

export function parseSyncArgs(argv, env = process.env) {
  const options = { all: false, dryRun: false, resume: false, suppliers: [...SUPPLIER_KEYS],
    batchSize: Number(env.PRICE_SYNC_BATCH_SIZE || 100), concurrency: Number(env.PRICE_SYNC_CONCURRENCY || 3),
    stateDir: env.PRICE_SYNC_STATE_DIR || '.price-sync' };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const [flag, ...tail] = argv[i].split('=');
    if (seen.has(flag)) throw fail('INVALID_ARGUMENT', `Duplicate option: ${flag}`);
    seen.add(flag);
    if (['--all', '--dry-run', '--resume', '--help'].includes(flag)) {
      if (tail.length) throw fail('INVALID_ARGUMENT', `${flag} does not accept a value.`);
      options[({ '--all': 'all', '--dry-run': 'dryRun', '--resume': 'resume', '--help': 'help' })[flag]] = true;
      continue;
    }
    if (!['--supplier', '--barcode', '--branch', '--batch-size', '--concurrency', '--state-dir'].includes(flag)) {
      throw fail('INVALID_ARGUMENT', `Unknown option: ${flag}`);
    }
    const value = tail.length ? tail.join('=') : argv[++i];
    if (!value || value.startsWith('--')) throw fail('INVALID_ARGUMENT', `Missing value for ${flag}.`);
    if (flag === '--supplier') {
      const supplier = value.toLowerCase();
      if (!SUPPLIER_KEYS.includes(supplier)) throw fail('INVALID_ARGUMENT', 'Choose dhamecha, united, bestway, booker, or parfetts.');
      options.suppliers = [supplier];
    } else if (flag === '--barcode') options.barcode = value.trim();
    else if (flag === '--branch') options.branch = value;
    else if (flag === '--state-dir') options.stateDir = value;
    else options[flag === '--batch-size' ? 'batchSize' : 'concurrency'] = Number(value);
  }
  if (options.all && options.barcode) throw fail('INVALID_ARGUMENT', 'Use --all or --barcode, not both.');
  if (options.barcode && !gtin(options.barcode)) throw fail('INVALID_BARCODE', 'The barcode must be a valid GTIN-8, UPC, EAN-13, or GTIN-14.');
  if (options.branch && (options.suppliers.length !== 1 || !/^\d+$/.test(options.branch))) {
    throw fail('INVALID_ARGUMENT', '--branch requires one --supplier and a numeric branch ID.');
  }
  if (!Number.isInteger(options.batchSize) || options.batchSize < 1 || options.batchSize > 5000) throw fail('INVALID_ARGUMENT', 'Batch size must be 1–5000.');
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 20) throw fail('INVALID_ARGUMENT', 'Concurrency must be 1–20.');
  options.all = !options.barcode;
  return options;
}

async function atomicJson(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temp, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`); await handle.sync(); }
  finally { await handle.close(); }
  await fs.rename(temp, file);
}

async function* jsonLines(file) {
  const input = createReadStream(file);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try { for await (const line of lines) if (line.trim()) yield JSON.parse(line); }
  finally { lines.close(); input.destroy(); }
}

async function acquireLock(directory) {
  const file = path.join(directory, 'run.lock');
  const owner = { pid: process.pid, host: os.hostname(), token: randomUUID() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.writeFile(file, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
      return async () => {
        const saved = JSON.parse(await fs.readFile(file, 'utf8'));
        if (saved.token === owner.token) await fs.unlink(file);
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const saved = JSON.parse(await fs.readFile(file, 'utf8'));
      if (saved.host !== owner.host) throw fail('RUN_LOCKED', 'This run is owned by another machine.');
      try { process.kill(saved.pid, 0); }
      catch (check) {
        if (check.code === 'ESRCH') {
          // Serialize stale-owner recovery. A second resume must not unlink a
          // fresh lock that another process acquired after checking the old PID.
          let recovery;
          try { recovery = await fs.open(`${file}.recovery`, 'wx', 0o600); }
          catch (error) {
            if (error.code === 'EEXIST') throw fail('RUN_LOCKED', 'Run-lock recovery is already in progress. If its process was killed, inspect the .recovery file before retrying.');
            throw error;
          }
          try {
            const current = JSON.parse(await fs.readFile(file, 'utf8'));
            if (current.token === saved.token) await fs.unlink(file);
          } finally { await recovery.close(); await fs.unlink(`${file}.recovery`); }
          continue;
        }
        throw check;
      }
      throw fail('RUN_LOCKED', 'This synchronization is already running.');
    }
  }
  throw fail('RUN_LOCKED', 'Could not acquire the synchronization lock.');
}

async function fileHash(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

// A partial last line can result from an interrupted append. Only that tail is
// discarded; malformed complete records refuse resume rather than lose work.
async function repairJournalTail(file) {
  const handle = await fs.open(file, 'a+', 0o600);
  try {
    let end = (await handle.stat()).size;
    const buffer = Buffer.alloc(65536);
    while (end > 0) {
      const start = Math.max(0, end - buffer.length);
      const { bytesRead } = await handle.read(buffer, 0, end - start, start);
      const newline = buffer.subarray(0, bytesRead).lastIndexOf(10);
      if (newline !== -1) { await handle.truncate(start + newline + 1); return; }
      end = start;
    }
    await handle.truncate(0);
  } finally { await handle.close(); }
}

function outcomeCounts(event) {
  const result = counters();
  result.processed = 1;
  if (event.status === 'synced') {
    result.fetched = 1;
    result.updated = event.resultStatus === 'updated' ? 1 : 0;
    result.unchanged = event.resultStatus === 'unchanged' ? 1 : 0;
    for (const key of counterNames) if (event.counts?.[key] != null) result[key] = event.counts[key];
  } else if (event.status === 'not_found') result.notFound = 1;
  else if (event.status === 'skipped') { result.skipped = 1; result.fetched = event.fetched ? 1 : 0; }
  else { result.failures = 1; result.authBlocked = event.status === 'auth_required' ? 1 : 0; }
  return result;
}

function mergeCounters(target, source, sign = 1) {
  for (const key of counterNames) target[key] += (source[key] || 0) * sign;
}

function reportFor(metadata, state, status, directory) {
  const totals = counters();
  for (const value of Object.values(state.suppliers)) mergeCounters(totals, value);
  let barcodesProcessed = 0;
  for (let i = 0; i < metadata.catalogue.validUniqueBarcodes; i++) {
    if (metadata.selection.suppliers.every((_, j) => state.done[i * metadata.selection.suppliers.length + j])) barcodesProcessed++;
  }
  return { runId: metadata.runId, mode: metadata.selection.dryRun ? 'dry-run' : 'apply', status,
    startedAt: metadata.startedAt, reportedAt: new Date().toISOString(),
    elapsedSeconds: Math.round((Date.now() - Date.parse(metadata.startedAt)) / 1000),
    catalogue: metadata.catalogue, barcodesProcessed, plannedSupplierChecks: state.done.length,
    apiRequests: state.apiRequests, failedTaskAttempts: state.failedTaskAttempts,
    legacyDeferredEvents: state.legacyDeferredEvents, pause: state.pause || null, throttle: state.throttle || null,
    remainingSupplierChecks: state.done.reduce((sum, value) => sum + (!value || value >= 4 ? 1 : 0), 0),
    totals, suppliers: state.suppliers, issueOccurrences: state.issues, directory };
}

export function formatSyncSummary(report) {
  const lines = [
    `${report.mode === 'dry-run' ? 'Dry run' : 'Price synchronization'}: ${report.status}`,
    `Database rows: ${report.catalogue.rowsScanned}; valid unique barcodes: ${report.catalogue.validUniqueBarcodes}.`,
    `Barcodes checked: ${report.barcodesProcessed}/${report.catalogue.validUniqueBarcodes}; supplier checks: ${report.totals.processed}/${report.plannedSupplierChecks}; API requests: ${report.apiRequests}`,
    `Catalogue skipped: ${report.catalogue.invalidBarcodes} invalid, ${report.catalogue.ambiguousBarcodes} ambiguous; duplicates: ${report.catalogue.duplicateBarcodes}`,
    '',
  ];
  const columns = [['Supplier', null], ['Fetched', 'fetched'], ['Updated', 'updated'], ['Same', 'unchanged'], ['New assoc', 'associationsCreated'],
    ['Unit updated', 'unitPricesUpdated'], ['Qty updated', 'quantityPricesUpdated'], ['Qty added', 'quantityPricesCreated'], ['Qty same', 'quantityPricesUnchanged'],
    ['Not found', 'notFound'], ['Skipped', 'skipped'], ['Failed', 'failures']];
  const table = [columns.map(([label]) => label), ...Object.entries(report.suppliers).map(([supplier, value]) => columns.map(([, key]) => String(key ? value[key] : supplier)))];
  const widths = columns.map((_, i) => Math.max(...table.map(row => row[i].length)));
  lines.push(...table.map(row => row.map((cell, i) => i ? cell.padStart(widths[i]) : cell.padEnd(widths[i])).join('  ')));
  lines.push('', `Totals: fetched ${report.totals.fetched}, updated ${report.totals.updated}, same ${report.totals.unchanged}, new supplier associations ${report.totals.associationsCreated}.`,
    `Unit pricing: updated ${report.totals.unitPricesUpdated}, added ${report.totals.unitPricesCreated}, same ${report.totals.unitPricesUnchanged}.`,
    `Quantity pricing: updated ${report.totals.quantityPricesUpdated}, added ${report.totals.quantityPricesCreated}, same ${report.totals.quantityPricesUnchanged}.`,
    `Price changes: ${report.totals.priceChanges}; history entries: ${report.totals.historyEntries}; failures: ${report.totals.failures}.`,
    `Elapsed: ${report.elapsedSeconds}s. Report: ${path.join(report.directory, 'summary.json')}`);
  if (report.pause) lines.push(`Paused: ${report.pause.reason}${report.pause.httpStatus ? ` (HTTP ${report.pause.httpStatus})` : ''}. ${report.remainingSupplierChecks} checks remain eligible for resume.${report.pause.retryAt ? ` Retry no earlier than ${report.pause.retryAt}.` : ''}`, 'Checkpoint saved. Run the same command with --resume after the reported problem is resolved.');
  if (report.legacyDeferredEvents) lines.push(`Recovered ${report.legacyDeferredEvents} previously blocked journal entries as pending work; these were not API failures.`);
  if (report.mode === 'dry-run') lines.push('Update/add/history counts are proposed changes. No database writes were made.');
  if (Object.keys(report.issueOccurrences || {}).length) lines.push(`Issues: ${Object.entries(report.issueOccurrences).map(([reason, count]) => `${reason}: ${count}`).join('; ')}`);
  return lines.join('\n');
}

export async function runPriceSync({ options, store, client, signal, log = console.log }) {
  const invocationStartedAt = new Date().toISOString();
  log('Preparing the database barcode snapshot and supplier configuration...');
  const resolved = await store.initialize({ suppliers: options.suppliers });
  const selection = { version: 1, database: resolved.identity, suppliers: options.suppliers,
    shops: Object.fromEntries(options.suppliers.map(key => [key, resolved.shops[key].id])),
    barcode: options.barcode ? gtin(options.barcode) : null, dryRun: options.dryRun,
    endpoint: client.config.baseUrl,
    branches: Object.fromEntries(options.suppliers.map(key => [key, options.branch ?? client.config.branches[key] ?? null])) };
  const fingerprint = hash(JSON.stringify(selection));
  const root = path.resolve(options.stateDir);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const pointer = path.join(root, `latest-${fingerprint}.json`);
  let directory, metadata;
  if (options.resume) {
    let saved;
    try { saved = JSON.parse(await fs.readFile(pointer, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') throw fail('NO_CHECKPOINT', 'No matching run to resume. Use the same supplier, branch, barcode, and dry-run options as the original run.'); throw error; }
    if (!/^[\w-]+$/.test(saved.runId)) throw fail('INVALID_CHECKPOINT', 'Invalid checkpoint path.');
    directory = path.join(root, saved.runId);
    metadata = JSON.parse(await fs.readFile(path.join(directory, 'run.json'), 'utf8'));
    if (metadata.fingerprint !== fingerprint) throw fail('CHECKPOINT_MISMATCH', 'The checkpoint belongs to another database or synchronization selection.');
  } else {
    const runId = `${new Date().toISOString().replaceAll(/[:.]/g, '-')}-${randomUUID()}`;
    directory = path.join(root, runId);
    await fs.mkdir(directory, { mode: 0o700 });
    const manifestPath = path.join(directory, 'barcodes.jsonl');
    const manifest = await fs.open(manifestPath, 'wx', 0o600);
    const catalogue = { rowsScanned: 0, validUniqueBarcodes: 0, invalidBarcodes: 0, ambiguousBarcodes: 0, duplicateBarcodes: 0 };
    try {
      for await (const row of store.iterateBarcodes({ batchSize: options.batchSize, barcode: options.barcode })) {
        if (signal?.aborted) throw fail('INTERRUPTED', 'Interrupted while reading the catalogue; rerun to build a fresh snapshot.');
        catalogue.rowsScanned += row.rowCount || 1;
        catalogue.duplicateBarcodes += row.duplicateCount || 0;
        if (row.status === 'ambiguous') { catalogue.ambiguousBarcodes++; continue; }
        if (row.status === 'invalid' || !gtin(row.barcode)) { catalogue.invalidBarcodes++; continue; }
        await manifest.write(`${JSON.stringify({ index: catalogue.validUniqueBarcodes, productId: row.productId, barcode: row.barcode })}\n`);
        catalogue.validUniqueBarcodes++;
      }
      await manifest.sync();
    } finally { await manifest.close(); }
    metadata = { runId, fingerprint, selection, catalogue, startedAt: invocationStartedAt, manifestHash: await fileHash(manifestPath) };
    await atomicJson(path.join(directory, 'run.json'), metadata);
    await atomicJson(pointer, { runId });
  }
  const release = await acquireLock(directory);
  let journal;
  let queue = Promise.resolve();
  try {
    if (await fileHash(path.join(directory, 'barcodes.jsonl')) !== metadata.manifestHash) throw fail('INVALID_CHECKPOINT', 'The barcode snapshot changed; refusing to resume.');
    const state = { done: new Uint8Array(metadata.catalogue.validUniqueBarcodes * options.suppliers.length),
      suppliers: Object.fromEntries(options.suppliers.map(key => [key, counters()])), apiRequests: 0, failedTaskAttempts: 0, legacyDeferredEvents: 0, issues: {}, pause: null, throttle: null };
    const journalPath = path.join(directory, 'events.jsonl');
    await repairJournalTail(journalPath);
    const reduce = event => {
      if (event.type === 'request') { state.apiRequests++; return; }
      if (event.type === 'throttle') { state.throttle = { reason: event.reason, retryAt: event.retryAt, intervalMs: event.intervalMs }; return; }
      if (event.type !== 'outcome' || !Number.isInteger(event.task) || event.task < 0 || event.task >= state.done.length
        || !statuses[event.status] || event.supplier !== options.suppliers[event.task % options.suppliers.length]) throw fail('INVALID_CHECKPOINT', 'Invalid event in synchronization journal.');
      // Older runners fabricated an outcome for each blocked supplier without
      // making a request. Keep the immutable journal but replay these as pending.
      if (event.status === 'auth_required' && event.reason === 'SUPPLIER_AUTH_REQUIRED') { state.legacyDeferredEvents++; return; }
      const previous = state.done[event.task];
      if (previous && previous < 4) throw fail('INVALID_CHECKPOINT', 'Duplicate completed task in synchronization journal.');
      if (previous) mergeCounters(state.suppliers[event.supplier], outcomeCounts({ status: previous === 5 ? 'auth_required' : 'failed' }), -1);
      mergeCounters(state.suppliers[event.supplier], outcomeCounts(event));
      state.done[event.task] = statuses[event.status];
      if (event.status === 'failed' || event.status === 'auth_required') state.failedTaskAttempts++;
      for (const reason of [...(event.reason ? [event.reason] : []), ...(event.warnings || [])]) state.issues[reason] = (state.issues[reason] || 0) + 1;
    };
    for await (const event of jsonLines(journalPath)) reduce(event);
    journal = await fs.open(journalPath, 'a', 0o600);
    const append = event => {
      const next = queue.then(async () => { await journal.write(`${JSON.stringify(event)}\n`); await journal.sync(); reduce(event); });
      queue = next;
      return next;
    };
    // Callbacks receive only the supplier; credentials and response bodies never
    // enter the progress journal. API retries are counted as separate requests.
    client.onRequest = ({ supplier }) => append({ type: 'request', supplier, at: new Date().toISOString() });
    client.restoreThrottle?.(state.throttle);
    let lastProgress = 0;
    const progress = async final => {
      if (!final && Date.now() - lastProgress < 10000) return;
      lastProgress = Date.now();
      await queue;
      const report = reportFor(metadata, state, final || 'running', directory);
      await atomicJson(path.join(directory, 'summary.json'), report);
      log(final ? formatSyncSummary(report) : `Barcodes checked ${report.barcodesProcessed}/${report.catalogue.validUniqueBarcodes}; supplier checks ${report.totals.processed}/${report.plannedSupplierChecks}; API requests ${report.apiRequests}: fetched ${report.totals.fetched}, updated ${report.totals.updated}, same ${report.totals.unchanged}, quantity updated ${report.totals.quantityPricesUpdated}, quantity added ${report.totals.quantityPricesCreated}, quantity same ${report.totals.quantityPricesUnchanged}, not found ${report.totals.notFound}, skipped ${report.totals.skipped}, failed ${report.totals.failures}.`);
      return report;
    };
    client.onThrottle = async ({ supplier, reason, retryAt, intervalMs }) => {
      await append({ type: 'throttle', supplier, reason, retryAt, intervalMs, at: new Date().toISOString() });
      log(`ShopControl ${reason}: all suppliers wait until ${retryAt}; request spacing ${intervalMs} ms. Ctrl+C saves the checkpoint.`);
      await progress();
    };
    log(`Catalogue: ${metadata.catalogue.rowsScanned} database rows; ${metadata.catalogue.invalidBarcodes} invalid/missing barcodes; ${metadata.catalogue.ambiguousBarcodes} ambiguous barcode groups skipped.`);
    log(`${options.dryRun ? 'Dry run' : 'Sync'}: ${metadata.catalogue.validUniqueBarcodes} unique barcodes × ${options.suppliers.length} suppliers. Checkpoint: ${directory}`);
    const processTask = async task => {
      if (signal?.aborted || state.pause) return;
      const { supplier, row, taskId } = task;
      const event = { type: 'outcome', task: taskId, supplier, barcode: row.barcode, at: new Date().toISOString() };
      try {
        const result = await client.fetchProduct({ supplier, barcode: row.barcode, branch: selection.branches[supplier], signal });
        if (result.status === 'not_found') await append({ ...event, status: 'not_found' });
        else if (result.status !== 'found') await append({ ...event, status: 'skipped', fetched: Boolean(result.matched), reason: result.reason || result.reasons?.join(',') || 'INVALID_SUPPLIER_PRODUCT' });
        else {
          const saved = await store.syncProduct({ productId: row.productId, barcode: row.barcode, supplier,
            branch: selection.branches[supplier], product: result.product, dryRun: options.dryRun, runId: metadata.runId });
          await append({ ...event, status: saved.status === 'skipped' ? 'skipped' : 'synced', fetched: true,
            resultStatus: saved.status, counts: saved.counts, reason: saved.reason, warnings: result.product.warnings });
        }
      } catch (error) {
        if (signal?.aborted) return; // The in-flight task remains eligible on resume.
        const auth = error.code === 'AUTH_REQUIRED';
        const reason = /^[A-Z0-9_]{1,80}$/.test(error.code || '') ? error.code : 'SYNC_FAILED';
        if (['AUTH_REQUIRED', 'ACCESS_BLOCKED', 'RATE_LIMITED'].includes(reason) && !state.pause) {
          state.pause = { reason, supplier, ...(Number.isInteger(error.httpStatus) && { httpStatus: error.httpStatus }),
            ...(Number.isFinite(Date.parse(error.retryAt)) && { retryAt: new Date(error.retryAt).toISOString() }) };
          log(`ShopControl ${reason}: stopping new checks and saving unfinished work for --resume.`);
        }
        if (!error.deferred) await append({ ...event, status: auth ? 'auth_required' : 'failed', reason });
      }
    };
    const processBatch = async tasks => {
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(options.concurrency, tasks.length) }, async () => {
        while (next < tasks.length && !signal?.aborted && !state.pause) { const task = tasks[next++]; await processTask(task); await progress(); }
      }));
    };
    let batch = [];
    for await (const row of jsonLines(path.join(directory, 'barcodes.jsonl'))) {
      if (signal?.aborted || state.pause) break;
      for (let j = 0; j < options.suppliers.length; j++) {
        const taskId = row.index * options.suppliers.length + j;
        if (state.done[taskId] && state.done[taskId] < 4) continue;
        batch.push({ row, supplier: options.suppliers[j], taskId });
      }
      if (batch.length >= options.batchSize * options.suppliers.length) { await processBatch(batch); batch = []; }
    }
    if (batch.length && !signal?.aborted && !state.pause) await processBatch(batch);
    await queue;
    const hasFailures = Object.values(state.suppliers).some(value => value.failures);
    const pausedStatus = state.pause ? ({ AUTH_REQUIRED: 'paused_auth', ACCESS_BLOCKED: 'paused_access', RATE_LIMITED: 'paused_rate_limit' })[state.pause.reason] : null;
    const report = await progress(signal?.aborted ? 'interrupted' : pausedStatus || (hasFailures ? 'completed_with_failures' : 'completed'));
    if (report.status === 'completed' && !options.dryRun && store.completeRun) {
      try { await store.completeRun({ runId: metadata.runId, suppliers: options.suppliers, branches: selection.branches }); }
      catch { log('Prices and summary are saved. Temporary recovery receipts will be cleaned on the next successful --resume.'); }
    }
    return report;
  } finally {
    await queue.catch(() => {});
    await journal?.close();
    await release();
  }
}
