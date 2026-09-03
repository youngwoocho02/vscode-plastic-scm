import { execFile } from 'child_process';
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

      const buf = await execBuffer(['cat', `${cmPath}#${ref}`], cwd);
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

function execRaw(args: string[], cwd: string, encoding: 'utf8' | 'buffer'): Promise<string | Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      _cmPath,
      args,
      { cwd, maxBuffer: 32 * 1024 * 1024, encoding: encoding as BufferEncoding },
      (err, stdout, stderr) => {
        if (err) {
          const msg = Buffer.isBuffer(stderr) ? stderr.toString() : String(stderr || '');
          reject(new Error(`cm ${args[0]} failed: ${msg || err.message}`));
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
    log(`[cm] start: ${args.join(' ')}`);
    try {
      const out = (await execRaw(args, cwd, 'utf8')) as string;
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

/** Raw stdout Buffer — for binary-safe comparison. */
function execBuffer(args: string[], cwd: string): Promise<Buffer> {
  return enqueueCm(async () => {
    const tAcquired = Date.now();
    log(`[cm] start: ${args.join(' ')}`);
    try {
      const out = await execRaw(args, cwd, 'buffer');
      const buf = Buffer.isBuffer(out) ? out : Buffer.from(String(out), 'utf8');
      log(`[cm]   done: ${args[0]} in ${Date.now() - tAcquired}ms (${buf.length}B)`);
      return buf;
    } catch (e: any) {
      log(`[cm]   FAIL: ${args[0]} in ${Date.now() - tAcquired}ms — ${e.message.slice(0, 120)}`);
      throw e;
    }
  });
}

// ---------- Pending changes (cm status) ----------

/**
 * Get pending workspace changes via `cm status`.
 *
 * `cm status` is the ONLY way Plastic exposes workspace-vs-base diffs
 * (`cm diff cs:N` is parent→cs:N history). It may over-report phantom `CH`
 * entries; refresh intentionally does not fetch file content to verify them.
 *
 * Output format with `--iscochanged --fieldseparator=\t`:
 *   STATUS TAB ABS_PATH TAB ISDIR TAB MERGEINFO
 */
export async function getPendingChangesRaw(cwd: string, baseCs: number): Promise<PlasticChange[]> {
  if (baseCs <= 0) {
    log(`[status] skipped — baseCs=${baseCs}`);
    return [];
  }
  const tStart = Date.now();
  let raw: string;
  try {
    raw = await exec([
      'status', '--noheader', '--all', '--machinereadable',
      '--iscochanged', '--fieldseparator=\t',
    ], cwd);
  } catch (e: any) {
    log(`[status] failed: ${e.message}`);
    return [];
  }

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

  return parsed;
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

/** Get diff between two changesets. Omit `fromCs` (or pass 0) for parent → `toCs`. */
export async function getChangesetDiff(
  cwd: string,
  fromCs: number | undefined,
  toCs: number,
): Promise<PlasticChange[]> {
  const args = fromCs && fromCs > 0
    ? ['diff', `cs:${fromCs}`, `cs:${toCs}`, `--format=${DIFF_FORMAT}`]
    : ['diff', `cs:${toCs}`, `--format=${DIFF_FORMAT}`];
  let raw: string;
  try {
    raw = await exec(args, cwd);
  } catch (e: any) {
    log(`getChangesetDiff failed: ${e.message}`);
    return [];
  }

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

// ---------- Branch history (cm find changeset) ----------

export interface BranchHistoryOptions {
  limit?: number;
  skip?: number;
}

function sqlQuote(value: string): string {
  return value.replace(/'/g, "''");
}

function branchNameVariants(branch: string): string[] {
  const raw = branch.replace(/^br:/, '').trim();
  if (!raw) return [];
  const names = new Set<string>([raw]);
  names.add(raw.startsWith('/') ? raw.slice(1) : `/${raw}`);
  return [...names];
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

async function findChangesets(
  cwd: string,
  where: string,
  options: BranchHistoryOptions = {},
): Promise<PlasticChangeset[]> {
  const limit = options.limit ?? 50;
  const skip = options.skip ?? 0;
  const args = [
    'find', 'changeset', `where ${where}`,
    'order', 'by', 'date', 'desc',
    'limit', String(limit),
  ];
  if (skip > 0) {
    args.push('offset', String(skip));
  }
  args.push('--xml', '--nototal');
  const raw = await exec(args, cwd);
  return parseChangesetXml(raw);
}

/** Recent changesets on a branch, newest first. */
export async function getBranchChangesets(
  cwd: string,
  branch: string,
  options: BranchHistoryOptions = {},
): Promise<PlasticChangeset[]> {
  const names = branchNameVariants(branch);
  if (names.length === 0) {
    log('[history] skip — empty branch');
    return [];
  }

  const where = names.map(n => `branch = '${sqlQuote(n)}'`).join(' or ');
  try {
    const items = await findChangesets(cwd, where, options);
    log(`[history] ${items.length} changesets for ${names.join('|')}` +
      (options.skip ? ` skip=${options.skip}` : ''));
    return items;
  } catch (e: any) {
    log(`[history] find failed: ${e.message}`);
    throw e;
  }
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

/** Get file content at a specific revision as UTF-8 text (cached). */
export async function getFileContent(cwd: string, filePath: string, ref: string): Promise<string> {
  try {
    const buf = await getFileContentBuffer(cwd, filePath, ref);
    return buf.toString('utf8');
  } catch (e: any) {
    log(`cat ${filePath}#${ref} failed: ${e.message}`);
    throw e;
  }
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

    const rootRaw = await exec(['gwp', '.', '--format={wkpath}'], cwd);
    const root = rootRaw.trim();
    if (!root) return undefined;

    log(`[info] branch=${branch || '(empty)'} cs=${changeset} repo=${repository || '(empty)'}`);
    return {
      root,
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
