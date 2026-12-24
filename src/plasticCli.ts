import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ChangeStatus, PlasticChange, PlasticChangeset, PlasticWorkspaceInfo } from './types';
import { parseStatusOutput } from './statusParser';
import { parseStatusHeader, parseWorkspaceInfoLine } from './workspaceInfo';
import {
  clearDiskContentCache,
  configureDiskContentCache,
  readDiskContent,
  writeDiskContent,
} from './diskContentCache';

// ---------- Module configuration (injected once at activation) ----------

let _output: vscode.OutputChannel | undefined;
let _cmPath = 'cm';

export function configure(output: vscode.OutputChannel, cmPath: string): void {
  _output = output;
  _cmPath = cmPath;
}

export function setCmPath(cmPath: string): void {
  _cmPath = cmPath;
}

export function configureContentCache(globalStorageUri: vscode.Uri, workspaceRoot: string): void {
  configureDiskContentCache(globalStorageUri, workspaceRoot);
}

function timestamp(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function log(msg: string): void {
  _output?.appendLine(`${timestamp()} ${msg}`);
}

/** Exposed diagnostic logger — used by contentProvider. */
export function logDiag(msg: string): void {
  _output?.appendLine(`${timestamp()} ${msg}`);
}

// ---------- Base content cache ----------
//
// Cache `cm cat path#cs:N` results keyed by `ref\0path`. Historical
// revisions are immutable in Plastic — once committed, cs:N's content
// never changes — so entries are never invalidated. New commits/branches
// generate new keys naturally; old keys just sit unused.
// Disk cache persists opened file contents across VS Code reloads.

const _contentCache = new Map<string, Buffer>();
let _cacheGeneration = 0;
let _clearInProgress = 0;

/** In-flight `cm cat` Promises keyed the same way as _contentCache.
 *  If a second request arrives for a key that's already being fetched,
 *  it shares the existing Promise instead of starting another cm cat. */
const _inflight = new Map<string, Promise<Buffer>>();
const _diskWrites = new Set<Promise<void>>();

/** Slash-normalized, lowercased path for leftover matching. */
export function pathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** Workspace-relative path with `/` separators — what `cm cat`/`undo`/`unco` expect. */
export function toCmPath(workspaceRoot: string, filePath: string): string {
  const root = path.resolve(workspaceRoot);
  const abs = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(root, filePath);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return filePath.replace(/\\/g, '/');
  }
  return rel.replace(/\\/g, '/');
}

function normalizeCacheKeyPath(p: string): string {
  let s = p.replace(/\\/g, '/');
  if (s.length >= 2 && /^[A-Z]$/.test(s[0]) && s[1] === ':') {
    s = s[0].toLowerCase() + s.slice(1);
  }
  return s;
}

function cacheKey(filePath: string, ref: string): string {
  return `${ref}\x00${normalizeCacheKeyPath(filePath)}`;
}

/** Clear cache — exposed as a user command for troubleshooting. */
export async function clearContentCache(): Promise<void> {
  lastComparison = undefined;
  _cacheGeneration++;
  _clearInProgress++;
  const pending = Array.from(_inflight.values());
  _inflight.clear();
  _contentCache.clear();
  try {
    await Promise.allSettled(pending);
    await Promise.allSettled(Array.from(_diskWrites));
    _contentCache.clear();
    await clearDiskContentCache();
    log('content cache cleared');
  } finally {
    _clearInProgress--;
  }
}

/**
 * Fetch base content at a specific revision, with caching.
 * All `cm cat` calls in the extension should go through this.
 */
async function catCached(cwd: string, filePath: string, ref: string): Promise<Buffer> {
  const cmPath = toCmPath(cwd, filePath);
  const key = cacheKey(cmPath, ref);
  const hit = _contentCache.get(key);
  if (hit) {
    log(`[cache] HIT  ${ref} ${cmPath} (${hit.length}B)`);
    return hit;
  }

  const pending = _inflight.get(key);
  if (pending) {
    log(`[cache] WAIT ${ref} ${cmPath} (joining in-flight)`);
    return pending;
  }

  log(`[cache] MISS ${ref} ${cmPath}`);
  const generation = _cacheGeneration;
  const mayPopulateCache = _clearInProgress === 0;
  let promise!: Promise<Buffer>;
  promise = (async () => {
    try {
      const diskHit = await readDiskContent(ref, cmPath);
      if (diskHit) {
        if (mayPopulateCache && _cacheGeneration === generation) {
          _contentCache.set(key, diskHit);
          log(`[cache] DISK ${ref} ${cmPath} (${diskHit.length}B, size=${_contentCache.size})`);
        }
        return diskHit;
      }

      const buf = await catBytes(cwd, `${cmPath}#${ref}`);
      if (mayPopulateCache && _cacheGeneration === generation) {
        _contentCache.set(key, buf);
        const diskWrite = writeDiskContent(ref, cmPath, buf)
          .catch(e => log(`[cache] disk write failed ${ref} ${cmPath}: ${e.message}`))
          .finally(() => _diskWrites.delete(diskWrite));
        _diskWrites.add(diskWrite);
        log(`[cache] STORE ${ref} ${cmPath} (${buf.length}B, size=${_contentCache.size})`);
      }
      return buf;
    } finally {
      // Clear in-flight whether fetch succeeded or failed; failure cases
      // should retry on the next call rather than serve a cached error.
      if (_inflight.get(key) === promise) {
        _inflight.delete(key);
      }
    }
  })();
  _inflight.set(key, promise);
  return promise;
}

// ---------- cm process execution ----------
//
// Plastic's `cm` takes a workspace-level lock. Diff opens can request several
// original documents at once, so `cm cat` calls still go through a semaphore.
//
// Bench numbers (standalone, 13 cm cat only):
//   limit=1  → 38s,   100% ok
//   limit=4  → 9s,    100% ok   ← chosen (safe under real load)
//   limit=6  → 7s,    100% ok   (standalone only — flakes in production)
//   limit=8  → 5s,    ~80% ok
// Real-world limit is lower than bench; 4 is the safe ceiling.

const CM_CONCURRENCY = 4;
let _cmActive = 0;
const _cmWaiters: Array<() => void> = [];

async function acquireCmSlot(): Promise<void> {
  if (_cmActive < CM_CONCURRENCY) { _cmActive++; return; }
  await new Promise<void>(resolve => _cmWaiters.push(resolve));
  _cmActive++;
}

function releaseCmSlot(): void {
  _cmActive--;
  const next = _cmWaiters.shift();
  if (next) next();
}

async function enqueueCm<T>(task: () => Promise<T>): Promise<T> {
  await acquireCmSlot();
  try {
    return await task();
  } finally {
    releaseCmSlot();
  }
}

function execRaw(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      _cmPath,
      args,
      { cwd, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`cm ${args[0]} failed: ${stderr || err.message}`));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

function exec(args: string[], cwd: string): Promise<string> {
  return enqueueCm(async () => {
    const tAcquired = Date.now();
    log(`[cm] start: ${args.slice(0, 12).join(' ')}${args.length > 12 ? ` … (${args.length} arguments)` : ''}`);
    try {
      const out = await execRaw(args, cwd);
      log(`[cm]   done: ${args[0]} in ${Date.now() - tAcquired}ms (${out.length}B)`);
      return out;
    } catch (e: any) {
      log(`[cm]   FAIL: ${args[0]} in ${Date.now() - tAcquired}ms — ${e.message.slice(0, 120)}`);
      throw e;
    }
  });
}

/** Run `cm` without throwing. Used when exit 0 can still be a no-op. */
export async function tryCm(
  args: string[],
  cwd: string,
): Promise<{ ok: boolean; stdout: string; error?: string }> {
  try {
    const stdout = await exec(args, cwd);
    return { ok: true, stdout };
  } catch (e: any) {
    return { ok: false, stdout: '', error: e?.message ?? String(e) };
  }
}

interface CatRequest {
  spec: string;
  resolve(content: Buffer): void;
  reject(error: Error): void;
}

const CAT_BATCH = 24;
/** Requests by workspace that arrived in the last few milliseconds. */
const _catQueues = new Map<string, CatRequest[]>();

/**
 * Exact bytes of a revision. `cm cat` re-encodes what it prints as text; only writing to a file keeps the original bytes.
 *
 * Starting `cm` takes far longer than reading one file, so requests that arrive together share one command.
 */
function catBytes(cwd: string, spec: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const request = { spec, resolve, reject };
    const queue = _catQueues.get(cwd);
    if (queue) {
      queue.push(request);
      return;
    }
    _catQueues.set(cwd, [request]);
    setTimeout(() => {
      const requests = _catQueues.get(cwd)!;
      _catQueues.delete(cwd);
      // `;` separates a revision from its output file, so a path that contains one cannot share a command.
      for (const r of requests.filter(r => r.spec.includes(';'))) void catBatch(cwd, [r]);
      const shared = requests.filter(r => !r.spec.includes(';'));
      while (shared.length) void catBatch(cwd, shared.splice(0, CAT_BATCH));
    }, 10);
  });
}

async function catBatch(cwd: string, batch: CatRequest[]): Promise<void> {
  let dir: string | undefined;
  try {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'plastic-cat-'));
    const files = batch.map((_, i) => path.join(dir!, String(i)));
    const args = batch.length === 1
      ? [batch[0].spec, `--file=${files[0]}`]
      : batch.map((r, i) => `${r.spec};${files[i]}`);
    await execWhenFree(['cat', ...args], cwd);
    await Promise.all(batch.map(async (r, i) => r.resolve(await fs.readFile(files[i]))));
  } catch (e: any) {
    // A failed command does not say which files are complete, so narrow it down to the revision that fails.
    // A workspace that stays busy fails for all of them.
    const half = Math.ceil(batch.length / 2);
    if (batch.length === 1 || isBusy(e)) batch.forEach(r => r.reject(e));
    else await Promise.all([catBatch(cwd, batch.slice(0, half)), catBatch(cwd, batch.slice(half))]);
  } finally {
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
        .catch(e => log(`[cm] temp cleanup failed ${dir}: ${e.message}`));
    }
  }
}

const BUSY_TIMEOUT_MS = 60_000;
const isBusy = (e: Error) => /workspace .* is busy/i.test(e.message);

/** Another `cm` or Plastic app can hold the workspace lock for seconds. Wait for it instead of reporting the file as unreadable. */
async function execWhenFree(args: string[], cwd: string): Promise<string> {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      return await exec(args, cwd);
    } catch (e: any) {
      if (!isBusy(e) || Date.now() > deadline) throw e;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
}

export async function getPendingChangesRaw(cwd: string, baseCs: number): Promise<PlasticChange[]> {
  if (baseCs <= 0) return [];
  return (await readStatus(cwd)).changes;
}

async function readStatus(cwd: string) {
  const tStart = Date.now();
  const output = await exec([
    'status', '--all', '--machinereadable', '--iscochanged', '--fieldseparator=\t',
  ], cwd);
  const header = /^\uFEFF?STATUS\t(\d+)\t[^\r\n]*\r?\n?/.exec(output);
  if (!header) throw new Error('Missing Plastic workspace changeset in status');
  const raw = output.slice(header[0].length);

  const { changes: parsed, stats } = parseStatusOutput(raw);
  const checkoutOnly = parsed.filter(c => c.checkoutOnly).length;
  const checkedOutChanged = parsed.filter(c => c.checkedOut && !c.checkoutOnly).length;
  log(
    `[status] parsed: ${stats.totalLines} lines, ` +
    `kept=${stats.kept} (A=${stats.byStatus[ChangeStatus.Added]} C=${stats.byStatus[ChangeStatus.Changed]} D=${stats.byStatus[ChangeStatus.Deleted]} M=${stats.byStatus[ChangeStatus.Moved]} P=${stats.byStatus[ChangeStatus.Private]}) ` +
    `CO-only=${checkoutOnly} CO+CH=${checkedOutChanged} ` +
    `skip: dir=${stats.skippedDir} noise=${stats.skippedNoStatus} ` +
    `in ${Date.now() - tStart}ms`
  );

  return { changes: parsed, baseCs: Number(header[1]) };
}

export async function readWorkspaceStatus(cwd: string) {
  const [status, workspace] = await Promise.all([readStatus(cwd), exec(['wi'], cwd)]);
  const { branch } = parseWorkspaceInfoLine(workspace);
  if (branch) return { ...status, branch };
  const info = await getWorkspaceInfo(cwd);
  if (!info || info.changeset !== status.baseCs) throw new Error('Cannot resolve Plastic workspace branch');
  return { ...status, branch: info.branch };
}

// ---------- Changeset diff (cm diff cs:X cs:Y) ----------

const FIELD_SEP = '\x1f';
const LINE_SEP = '\x1e';
const DIFF_FORMAT = `${LINE_SEP}{status}${FIELD_SEP}{path}${FIELD_SEP}{srccmpath}${FIELD_SEP}{type}`;

function unquote(s: string): string {
  return s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;
}

function parseDiffStatus(s: string): ChangeStatus | undefined {
  switch (s.toUpperCase()) {
    case 'A': return ChangeStatus.Added;
    case 'C': return ChangeStatus.Changed;
    case 'D': return ChangeStatus.Deleted;
    case 'M': return ChangeStatus.Moved;
    default:  return undefined;
  }
}

let lastComparison: { cwd: string; from?: number; to: number; result: Promise<PlasticChange[]> } | undefined;

export function getChangesetDiff(cwd: string, from: number | undefined, to: number): Promise<PlasticChange[]> {
  if (lastComparison?.cwd === cwd && lastComparison.from === from && lastComparison.to === to) {
    log(`[diff] reuse ${from ?? 'parent'} → ${to}`);
    return lastComparison.result;
  }
  const result = readChangesetDiff(cwd, from, to).catch(error => {
    if (lastComparison?.result === result) lastComparison = undefined;
    throw error;
  });
  lastComparison = { cwd, from, to, result };
  return result;
}

async function readChangesetDiff(
  cwd: string,
  fromCs: number | undefined,
  toCs: number,
): Promise<PlasticChange[]> {
  const args = fromCs && fromCs > 0
    ? ['diff', `cs:${fromCs}`, `cs:${toCs}`, `--format=${DIFF_FORMAT}`]
    : ['diff', `cs:${toCs}`, `--format=${DIFF_FORMAT}`];
  const raw = await exec(args, cwd);

  const changes: PlasticChange[] = [];
  for (const record of raw.split(LINE_SEP)) {
    const line = record.trim();
    if (!line) continue;
    const parts = line.split(FIELD_SEP);
    if (parts.length < 4) continue;

    const status = parseDiffStatus(parts[0].trim());
    if (!status) continue;

    const p = unquote(parts[1]);
    const srcPath = unquote(parts[2]);
    const type = parts[3].trim();
    if (type === 'D' || !p) continue;

    const change: PlasticChange = { status, path: p };
    if (status === ChangeStatus.Moved && srcPath) change.oldPath = srcPath;
    changes.push(change);
  }
  return changes;
}

export interface HistoryQuery {
  skip?: number;
  branches?: readonly string[];
  before?: number;
  id?: number;
  search?: string;
  limit: number;
}

function quoted(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

function xmlTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i');
  const m = block.match(re);
  return m ? decodeXml(m[1].trim()) : '';
}

function decodeXml(s: string): string {
  const cdata = s.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdata) return cdata[1];
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parsePlasticDate(s: string): Date {
  const iso = Date.parse(s);
  if (!Number.isNaN(iso)) return new Date(iso);
  const m = s.match(
    /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/,
  );
  if (!m) return new Date(NaN);
  const a = parseInt(m[1], 10);
  const b = parseInt(m[2], 10);
  const y = parseInt(m[3], 10);
  const hh = m[4] ? parseInt(m[4], 10) : 0;
  const mm = m[5] ? parseInt(m[5], 10) : 0;
  const ss = m[6] ? parseInt(m[6], 10) : 0;
  if (a > 12) return new Date(y, b - 1, a, hh, mm, ss);
  if (b > 12) return new Date(y, a - 1, b, hh, mm, ss);
  return new Date(y, b - 1, a, hh, mm, ss);
}

function parseChangesetXml(raw: string): PlasticChangeset[] {
  const items: PlasticChangeset[] = [];
  const re = /<CHANGESET\b[^>]*>([\s\S]*?)<\/CHANGESET>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const block = match[1];
    const id = parseInt(xmlTag(block, 'CHANGESETID') || xmlTag(block, 'NAME'), 10);
    if (!Number.isFinite(id) || id <= 0) continue;
    const parentRaw = xmlTag(block, 'PARENT');
    const parentId = parseInt(parentRaw, 10);
    const dateText = xmlTag(block, 'DATE');
    items.push({
      id,
      parentId: Number.isFinite(parentId) && parentId > 0 && parentId !== id ? parentId : undefined,
      date: parsePlasticDate(dateText),
      dateText,
      owner: xmlTag(block, 'OWNER'),
      comment: xmlTag(block, 'COMMENT'),
      branch: xmlTag(block, 'BRANCH'),
    });
  }
  return items;
}

export async function findChangesets(cwd: string, query: HistoryQuery): Promise<PlasticChangeset[]> {
  const conditions: string[] = [];
  if (query.branches?.length) {
    const branches = query.branches.map(branch => 'branch = ' + quoted(branch));
    conditions.push('(' + branches.join(' or ') + ')');
  }
  if (query.before !== undefined) conditions.push('changesetid < ' + query.before);
  if (query.id !== undefined) conditions.push('changesetid = ' + query.id);
  if (query.search) {
    const match = query.search.match(/^(?:cs:)?(\d+)$/i);
    conditions.push(match ? 'changesetid = ' + Number(match[1]) : 'comment like ' + quoted('%' + query.search + '%'));
  }
  const args = ['find', 'changeset'];
  if (conditions.length) args.push('where ' + conditions.join(' and '));
  args.push('order', 'by', 'changesetid', 'desc', 'limit', String(query.limit));
  if (query.skip) args.push('offset', String(query.skip));
  args.push('--xml', '--nototal');
  return parseChangesetXml(await exec(args, cwd));
}

export async function listBranches(cwd: string) {
  const raw = await exec(['find', 'branch', '--format={changeset}:{name}', '--nototal'], cwd);
  return raw.split(/\r?\n/).filter(Boolean).map(line => {
    const separator = line.indexOf(':');
    return { revision: line.slice(0, separator), name: line.slice(separator + 1) };
  });
}

export async function mergeParents(cwd: string, items: PlasticChangeset[]): Promise<Map<number, number[]>> {
  const parents = new Map<number, number[]>();
  if (!items.length) return parents;
  const targets = items.map(item => 'dstchangeset = ' + item.id);
  const raw = await exec(['find', 'merge', 'where ' + targets.join(' or '), '--format={srcchangeset}:{dstchangeset}:{type}', '--nototal'], cwd);
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    const [source, destination, type] = line.split(':');
    if (type !== 'merge') continue;
    const ids = parents.get(Number(destination)) ?? [];
    ids.push(Number(source));
    parents.set(Number(destination), ids);
  }
  return parents;
}

/** Parent changeset id, when `{parent}` was missing from the list query. */
export async function getChangesetParent(cwd: string, cs: number): Promise<number | undefined> {
  try {
    const raw = await exec([
      'find', 'changeset',
      `where changesetid = ${cs} and returnparent = 'true'`,
      '--format={changesetid}',
      '--nototal',
    ], cwd);
    const parentId = parseInt(raw.trim(), 10);
    return Number.isFinite(parentId) && parentId > 0 && parentId !== cs ? parentId : undefined;
  } catch (e: any) {
    log(`[history] parent lookup failed for cs:${cs}: ${e.message}`);
    return undefined;
  }
}

/** Revert a tracked pending change back to workspace base. */
export async function undoPendingChange(cwd: string, change: PlasticChange): Promise<void> {
  if (change.status === ChangeStatus.Private) {
    throw new Error(`Cannot undo untracked file: ${change.path}`);
  }

  const result = await undoPendingPaths(cwd, [change.path]);
  if (result.failed.length > 0) {
    throw new Error(result.failed[0].error);
  }
}

/** Revert many pending paths with `cm undo`. */
export async function undoPendingPaths(
  cwd: string,
  paths: string[],
): Promise<{ undone: string[]; failed: Array<{ path: string; error: string }> }> {
  const undone: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];
  if (paths.length === 0) {
    return { undone, failed };
  }

  const cmPaths = paths.map(p => toCmPath(cwd, p));
  for (const chunk of chunkPathsByArgLength(cmPaths)) {
    try {
      await exec(['undo', ...chunk], cwd);
      log(`[undo] batch ${chunk.length}`);
      undone.push(...chunk);
    } catch {
      for (const filePath of chunk) {
        try {
          await exec(['undo', filePath], cwd);
          log(`[undo] ${filePath}`);
          undone.push(filePath);
        } catch (err: any) {
          failed.push({ path: filePath, error: err?.message ?? String(err) });
          log(`[undo] FAIL ${filePath}: ${err?.message ?? err}`);
        }
      }
    }
  }

  return { undone, failed };
}

const UNCO_ARG_BUDGET = 24000;

export function chunkPathsByArgLength(paths: string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let used = 0;
  for (const p of paths) {
    const cost = p.length + 1;
    if (current.length > 0 && used + cost > UNCO_ARG_BUDGET) {
      chunks.push(current);
      current = [];
      used = 0;
    }
    current.push(p);
    used += cost;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

async function uncoOrUndoPath(cwd: string, filePath: string): Promise<void> {
  const cmPath = toCmPath(cwd, filePath);
  try {
    await exec(['unco', '--all', cmPath], cwd);
    log(`[unco --all] ${cmPath}`);
  } catch {
    await exec(['undo', cmPath], cwd);
    log(`[undo] fallback from unco --all: ${cmPath}`);
  }
}

/** Drop identical-to-head pending files from Plastic (`cm unco --all`, `cm undo` fallback). */
export async function uncoPendingPaths(
  cwd: string,
  paths: string[],
): Promise<{ undone: string[]; failed: Array<{ path: string; error: string }> }> {
  const undone: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];
  if (paths.length === 0) {
    return { undone, failed };
  }

  const cmPaths = paths.map(p => toCmPath(cwd, p));
  for (const chunk of chunkPathsByArgLength(cmPaths)) {
    try {
      const out = await exec(['unco', '--all', ...chunk], cwd);
      log(`[unco --all] batch ${chunk.length}${out.trim() ? ` — ${out.trim().slice(0, 200)}` : ''}`);
      undone.push(...chunk);
    } catch {
      for (const filePath of chunk) {
        try {
          await uncoOrUndoPath(cwd, filePath);
          undone.push(filePath);
        } catch (err: any) {
          failed.push({ path: filePath, error: err?.message ?? String(err) });
          log(`[unco] FAIL ${filePath}: ${err?.message ?? err}`);
        }
      }
    }
  }

  return { undone, failed };
}

// ---------- File content ----------

/** Get file content at a specific revision (cached). */
export async function getFileContentBuffer(cwd: string, filePath: string, ref: string): Promise<Buffer> {
  return catCached(cwd, filePath, ref);
}

// ---------- Workspace metadata ----------

export async function getWorkspaceInfo(cwd: string): Promise<PlasticWorkspaceInfo | undefined> {
  try {
    const headerRaw = await exec(['status', '--header'], cwd);
    const parsed = parseStatusHeader(headerRaw);
    let { branch, repository } = parsed;
    const changeset = parsed.changeset;

    if (!branch) {
      const wiRaw = await exec(['wi'], cwd);
      const wi = parseWorkspaceInfoLine(wiRaw);
      branch = wi.branch;
      if (!repository) repository = wi.repository;
      log(`[info] header had no branch; wi → ${branch || '(empty)'}`);
    }

    if (!branch && changeset > 0) {
      try {
        const raw = await exec([
          'find', 'changeset', `where changesetid = ${changeset}`,
          '--format={branch}', '--nototal',
        ], cwd);
        branch = raw.trim().split(/\r?\n/)[0]?.trim() ?? '';
        log(`[info] branch from cs:${changeset} → ${branch || '(empty)'}`);
      } catch (e: any) {
        log(`[info] branch lookup from cs:${changeset} failed: ${e.message}`);
      }
    }

    log(`[info] branch=${branch || '(empty)'} cs=${changeset} repo=${repository || '(empty)'}`);
    return {
      branch,
      changeset,
      repository: repository || 'default',
    };
  } catch (e: any) {
    log(`getWorkspaceInfo failed: ${e.message}`);
    return undefined;
  }
}

/** Check if a directory is inside a Plastic SCM workspace. */
export async function isPlasticWorkspace(cwd: string): Promise<boolean> {
  try {
    await exec(['wi'], cwd);
    return true;
  } catch {
    return false;
  }
}
