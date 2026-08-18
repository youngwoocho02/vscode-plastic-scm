import { ChangeStatus, PlasticChange } from './types';
import {
  chunkPathsByArgLength,
  getPendingChangesRaw,
  logDiag,
  pathKey,
  toCmPath,
  tryCm,
} from './plasticCli';
import { findIdenticalChanges } from './identicalFilter';

export interface IdenticalCleanupResult {
  scannedCount: number;
  identicalFound: number;
  clearedCount: number;
  leftoverCount: number;
  failedCount: number;
  failedSample: string;
  clearedSample: string;
}

type DropCommand = 'undo' | 'unco' | 'unco-all';

function dropCommandsFor(change: PlasticChange): DropCommand[] {
  if (change.checkoutOnly) {
    return ['unco', 'unco-all', 'undo'];
  }
  if (change.checkedOut) {
    return ['unco-all', 'undo', 'unco'];
  }
  return ['undo', 'unco-all', 'unco'];
}

function argsFor(cmd: DropCommand, paths: string[]): string[] {
  if (cmd === 'undo') return ['undo', ...paths];
  if (cmd === 'unco') return ['unco', ...paths];
  return ['unco', '--all', ...paths];
}

async function pendingKeySet(cwd: string, baseCs: number): Promise<Set<string>> {
  const rows = await getPendingChangesRaw(cwd, baseCs);
  return new Set(rows.map(c => pathKey(c.path)));
}

function leftoversOf(changes: PlasticChange[], keys: Set<string>): PlasticChange[] {
  return changes.filter(c => keys.has(pathKey(c.path)));
}

function summarizeCodes(changes: PlasticChange[]): string {
  const counts = new Map<string, number>();
  for (const change of changes) {
    const code = change.rawCode || (change.checkoutOnly ? 'CO' : change.checkedOut ? 'CO+CH' : 'CH');
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts.entries()].map(([code, n]) => `${code}=${n}`).join(' ') || 'none';
}

async function runDrop(
  cwd: string,
  cmd: DropCommand,
  changes: PlasticChange[],
): Promise<number> {
  const cmPaths = changes.map(c => toCmPath(cwd, c.path));
  let failed = 0;

  for (const chunk of chunkPathsByArgLength(cmPaths)) {
    const batch = await tryCm(argsFor(cmd, chunk), cwd);
    const out = (batch.stdout || '').trim().slice(0, 180) || '(empty)';
    logDiag(`[identical] ${cmd} batch n=${chunk.length} ok=${batch.ok} out=${out}${batch.error ? ` err=${batch.error}` : ''}`);
    if (batch.ok) {
      continue;
    }
    for (const filePath of chunk) {
      const one = await tryCm(argsFor(cmd, [filePath]), cwd);
      logDiag(
        `[identical] ${cmd} ${filePath} ok=${one.ok} out=${(one.stdout || '').trim().slice(0, 80) || '(empty)'}` +
        `${one.error ? ` err=${one.error}` : ''}`,
      );
      if (!one.ok) {
        failed++;
      }
    }
  }

  return failed;
}

async function lastResortDrop(cwd: string, change: PlasticChange): Promise<void> {
  const rel = toCmPath(cwd, change.path);
  const abs = change.path.replace(/\\/g, '/');
  const variants = rel.toLowerCase() === abs.toLowerCase() ? [rel] : [rel, change.path];
  for (const filePath of variants) {
    for (const cmd of dropCommandsFor(change)) {
      const one = await tryCm(argsFor(cmd, [filePath]), cwd);
      logDiag(
        `[identical] last-resort ${cmd} ${filePath} ok=${one.ok} ` +
        `out=${(one.stdout || '').trim().slice(0, 80) || '(empty)'}` +
        `${one.error ? ` err=${one.error}` : ''}`,
      );
    }
  }
}

/**
 * Scan unfiltered pending Changed files (plus checkout-only), drop those
 * identical to head, and count success only from a later `cm status`.
 */
export async function runIdenticalCleanup(
  workspaceRoot: string,
  baseCs: number,
  onProgress?: (message: string) => void,
): Promise<IdenticalCleanupResult> {
  const empty: IdenticalCleanupResult = {
    scannedCount: 0,
    identicalFound: 0,
    clearedCount: 0,
    leftoverCount: 0,
    failedCount: 0,
    failedSample: '',
    clearedSample: '',
  };

  onProgress?.('comparing all pending Changed files to head');
  const raw = await getPendingChangesRaw(workspaceRoot, baseCs);
  const changedFiles = raw.filter(c => c.status === ChangeStatus.Changed);

  logDiag(
    `[identical] unfiltered pending=${raw.length} ` +
    `Changed=${changedFiles.length} checkoutOnly=${raw.filter(c => c.checkoutOnly).length} ` +
    `codes: ${summarizeCodes(changedFiles)} (SCM view filters ignored)`,
  );

  const { identical, scannedCount, differentCount, skipCount } = await findIdenticalChanges(
    raw,
    workspaceRoot,
    baseCs,
  );
  logDiag(
    `[identical] compare scanned=${scannedCount} identical=${identical.length} ` +
    `different=${differentCount} skip=${skipCount}` +
    (identical.length > 0
      ? ` sample=${identical.slice(0, 5).map(c => toCmPath(workspaceRoot, c.path)).join(' | ')}`
      : ''),
  );

  if (identical.length === 0) {
    return { ...empty, scannedCount };
  }

  onProgress?.(`removing ${identical.length} files from pending`);

  const groups: Array<{ name: string; items: PlasticChange[] }> = [
    { name: 'CH', items: identical.filter(c => !c.checkedOut) },
    { name: 'CO+CH', items: identical.filter(c => !!c.checkedOut && !c.checkoutOnly) },
    { name: 'CO', items: identical.filter(c => !!c.checkoutOnly) },
  ];

  let failedCount = 0;
  for (const group of groups) {
    if (group.items.length === 0) {
      continue;
    }
    let remaining = group.items;
    const cmds = dropCommandsFor(remaining[0]);
    logDiag(`[identical] ${group.name} n=${remaining.length} cmds=${cmds.join(' → ')}`);
    for (const cmd of cmds) {
      if (remaining.length === 0) {
        break;
      }
      failedCount += await runDrop(workspaceRoot, cmd, remaining);
      const keys = await pendingKeySet(workspaceRoot, baseCs);
      const next = leftoversOf(remaining, keys);
      logDiag(
        `[identical] ${group.name} after ${cmd}: gone=${remaining.length - next.length} leftover=${next.length}`,
      );
      remaining = next;
    }
    if (remaining.length > 0) {
      logDiag(`[identical] ${group.name} last-resort n=${remaining.length}`);
      for (const change of remaining) {
        await lastResortDrop(workspaceRoot, change);
      }
      const keys = await pendingKeySet(workspaceRoot, baseCs);
      remaining = leftoversOf(remaining, keys);
      logDiag(`[identical] ${group.name} after last-resort leftover=${remaining.length}`);
    }
  }

  const after = await pendingKeySet(workspaceRoot, baseCs);
  const cleared = identical.filter(c => !after.has(pathKey(c.path)));
  const leftover = identical.filter(c => after.has(pathKey(c.path)));
  logDiag(
    `[identical] verified removed=${cleared.length}/${identical.length}` +
    (leftover.length > 0
      ? ` leftover=${leftover.map(c => `${toCmPath(workspaceRoot, c.path)}[${c.rawCode ?? '?'}]`).join(' | ')}`
      : ''),
  );

  return {
    scannedCount,
    identicalFound: identical.length,
    clearedCount: cleared.length,
    leftoverCount: leftover.length,
    failedCount,
    failedSample: leftover[0] ? toCmPath(workspaceRoot, leftover[0].path) : '',
    clearedSample: cleared[0] ? cleared[0].path.replace(/^.*[/\\]/, '') : '',
  };
}
