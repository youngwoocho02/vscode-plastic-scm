import * as fs from 'fs/promises';
import * as path from 'path';
import { ChangeStatus, PlasticChange } from './types';
import { getPendingChangesRaw, logDiag, pathKey, toCmPath } from './plasticCli';

/** Plastic update/merge leftover: Foo.cs.private, Foo.cs.private.0, plus Unity .meta. */
const PRIVATE_LEFTOVER_RE = /\.private(?:\.\d+)?(?:\.meta)?$/i;

export function isPrivateLeftoverPath(filePath: string): boolean {
  return PRIVATE_LEFTOVER_RE.test(path.posix.basename(filePath.replace(/\\/g, '/')));
}

export interface PrivateCleanupResult {
  scannedCount: number;
  foundCount: number;
  clearedCount: number;
  leftoverCount: number;
  failedSample: string;
  clearedSample: string;
}

function toAbs(workspaceRoot: string, filePath: string): string {
  return path.isAbsolute(filePath) ? filePath : path.join(workspaceRoot, filePath);
}

async function fileExists(absPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(absPath);
    return st.isFile();
  } catch {
    return false;
  }
}

function companionMeta(filePath: string): string | undefined {
  if (filePath.toLowerCase().endsWith('.meta')) {
    return undefined;
  }
  return `${filePath}.meta`;
}

async function collectDeleteTargets(
  workspaceRoot: string,
  leftovers: PlasticChange[],
): Promise<string[]> {
  const absPaths = new Map<string, string>();
  const add = (filePath: string): void => {
    const abs = path.normalize(toAbs(workspaceRoot, filePath));
    absPaths.set(pathKey(abs), abs);
  };

  for (const change of leftovers) {
    add(change.path);
    const meta = companionMeta(change.path);
    if (meta) {
      add(meta);
    }
  }

  const existing: string[] = [];
  for (const abs of absPaths.values()) {
    if (await fileExists(abs)) {
      existing.push(abs);
    }
  }
  return existing;
}

async function pendingLeftoverKeys(cwd: string, baseCs: number): Promise<Set<string>> {
  const rows = await getPendingChangesRaw(cwd, baseCs);
  return new Set(
    rows
      .filter(c => c.status === ChangeStatus.Private && isPrivateLeftoverPath(c.path))
      .map(c => pathKey(c.path)),
  );
}

/**
 * Delete Plastic `.private` / `.private.N` leftovers (and their `.meta`).
 * Only untracked Private entries — never controlled files.
 */
export async function runPrivateCleanup(
  workspaceRoot: string,
  baseCs: number,
  onProgress?: (message: string) => void,
): Promise<PrivateCleanupResult> {
  onProgress?.('finding Plastic .private leftovers');
  const raw = await getPendingChangesRaw(workspaceRoot, baseCs);
  const privates = raw.filter(c => c.status === ChangeStatus.Private);
  const leftovers = privates.filter(c => isPrivateLeftoverPath(c.path));

  logDiag(
    `[private] unfiltered pending=${raw.length} Private=${privates.length} ` +
    `leftovers=${leftovers.length}` +
    (leftovers.length > 0
      ? ` sample=${leftovers.slice(0, 5).map(c => toCmPath(workspaceRoot, c.path)).join(' | ')}`
      : ''),
  );

  if (leftovers.length === 0) {
    return {
      scannedCount: privates.length,
      foundCount: 0,
      clearedCount: 0,
      leftoverCount: 0,
      failedSample: '',
      clearedSample: '',
    };
  }

  const targets = await collectDeleteTargets(workspaceRoot, leftovers);
  onProgress?.(`deleting ${targets.length} .private leftover files`);
  logDiag(`[private] delete targets=${targets.length}`);

  const deleted: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];
  for (const abs of targets) {
    try {
      await fs.unlink(abs);
      deleted.push(abs);
      logDiag(`[private] deleted ${toCmPath(workspaceRoot, abs)}`);
    } catch (err: any) {
      failed.push({ path: abs, error: err?.message ?? String(err) });
      logDiag(`[private] FAIL ${toCmPath(workspaceRoot, abs)}: ${err?.message ?? err}`);
    }
  }

  const afterKeys = await pendingLeftoverKeys(workspaceRoot, baseCs);
  const stillPending = leftovers.filter(c => afterKeys.has(pathKey(c.path)));
  const stillOnDisk: string[] = [];
  for (const change of leftovers) {
    if (await fileExists(toAbs(workspaceRoot, change.path))) {
      stillOnDisk.push(change.path);
    }
  }

  const leftoverPaths = new Set([
    ...stillPending.map(c => pathKey(c.path)),
    ...stillOnDisk.map(p => pathKey(p)),
  ]);
  const cleared = leftovers.filter(c => !leftoverPaths.has(pathKey(c.path)));

  logDiag(
    `[private] verified removed=${cleared.length}/${leftovers.length} ` +
    `unlinked=${deleted.length} unlinkFail=${failed.length} ` +
    `stillPending=${stillPending.length} stillOnDisk=${stillOnDisk.length}` +
    (leftoverPaths.size > 0
      ? ` leftover=${[...leftoverPaths].slice(0, 5).join(' | ')}`
      : ''),
  );

  const leftoverSample = stillPending[0]?.path ?? stillOnDisk[0] ?? failed[0]?.path ?? '';
  return {
    scannedCount: privates.length,
    foundCount: leftovers.length,
    clearedCount: cleared.length,
    leftoverCount: leftoverPaths.size,
    failedSample: leftoverSample ? toCmPath(workspaceRoot, leftoverSample) : '',
    clearedSample: cleared[0] ? path.basename(cleared[0].path) : '',
  };
}
