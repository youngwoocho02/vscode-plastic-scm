import * as vscode from 'vscode';
import * as path from 'path';
import { ChangeStatus, EMPTY_REF, PlasticChange, PlasticChangeset } from './types';
import { parsePlasticUri, toPlasticUri } from './plasticUri';
import {
  getPendingChangesRaw,
  getWorkspaceInfo,
  getChangesetDiff,
  getChangesetParent,
  clearContentCache,
  logDiag,
  undoPendingPaths,
} from './plasticCli';
import { PlasticContentProvider } from './contentProvider';
import { PlasticHistoryView } from './historyView';
import { runIdenticalCleanup } from './identicalCleanup';
import { runPrivateCleanup } from './privateCleanup';

interface DiffUris {
  originalUri: vscode.Uri;
  modifiedUri: vscode.Uri;
}

/** SourceControlResourceState extended with the proposed multi-diff fields. */
type MultiDiffResourceState = vscode.SourceControlResourceState & {
  multiDiffEditorOriginalUri?: vscode.Uri;
  multiFileDiffEditorModifiedUri?: vscode.Uri;
};

/**
 * Read-only Plastic SCM integration: shows pending changes in the SCM view
 * and provides Git-style diffs (single-click + multi-diff editor).
 *
 * Data source is `cm status`; historical content is fetched only for files
 * VS Code actually opens in a diff.
 */
export class PlasticScmProvider implements vscode.Disposable, vscode.QuickDiffProvider, vscode.FileDecorationProvider {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly sourceControl: vscode.SourceControl;
  private readonly addedGroup: vscode.SourceControlResourceGroup;
  private readonly changedGroup: vscode.SourceControlResourceGroup;
  private readonly deletedGroup: vscode.SourceControlResourceGroup;
  private readonly privateGroup: vscode.SourceControlResourceGroup;
  private readonly contentProvider: PlasticContentProvider;
  private readonly historyView: PlasticHistoryView;
  private refreshTimer: ReturnType<typeof setInterval> | undefined;
  private refreshInflight: Promise<void> | undefined;
  private mutating = false;
  private changeByPath = new Map<string, PlasticChange>();

  private readonly _onDidChangeDecorations = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this._onDidChangeDecorations.event;
  private readonly multiDiffSourceUri = vscode.Uri.parse('plastic-multi-diff:changes');
  private _multiDiffOpen = false;
  private lastOpenedMultiDiffFingerprint: string | undefined;
  private lastRawChanges: PlasticChange[] = [];

  /** Most recent fetch result — reused by viewAllChanges.
   *  All fields are swapped together so viewAllChanges can never read
   *  an old baseCs with new changes. */
  private lastSnapshot: {
    changes: PlasticChange[];
    baseCs: number;
    branch: string;
    time: number;
  } = { changes: [], baseCs: 0, branch: '', time: 0 };

  constructor(
    private readonly workspaceRoot: string,
    private readonly context: vscode.ExtensionContext
  ) {
    this.sourceControl = vscode.scm.createSourceControl(
      'plastic',
      'Plastic SCM',
      vscode.Uri.file(workspaceRoot)
    );
    this.sourceControl.acceptInputCommand = undefined as any;
    this.sourceControl.inputBox.visible = false;
    this.sourceControl.quickDiffProvider = this;
    this.disposables.push(this.sourceControl);

    this.addedGroup = this.sourceControl.createResourceGroup('added', 'Added');
    this.addedGroup.hideWhenEmpty = true;
    this.disposables.push(this.addedGroup);

    this.changedGroup = this.sourceControl.createResourceGroup('changed', 'Changes');
    this.changedGroup.hideWhenEmpty = true;
    this.disposables.push(this.changedGroup);

    this.deletedGroup = this.sourceControl.createResourceGroup('deleted', 'Deleted');
    this.deletedGroup.hideWhenEmpty = true;
    this.disposables.push(this.deletedGroup);

    this.privateGroup = this.sourceControl.createResourceGroup('private', 'Untracked');
    this.privateGroup.hideWhenEmpty = true;
    this.disposables.push(this.privateGroup);

    this.contentProvider = new PlasticContentProvider(workspaceRoot);
    this.historyView = new PlasticHistoryView(workspaceRoot);
    this.disposables.push(
      vscode.workspace.registerTextDocumentContentProvider('plastic', this.contentProvider),
      this.historyView,
    );

    this.disposables.push(
      vscode.commands.registerCommand('plasticDiff.viewAllChanges', () => this.viewAllChanges()),
      vscode.commands.registerCommand('plasticDiff.viewChangesetDiff', () => this.viewChangesetDiff()),
      vscode.commands.registerCommand('plasticDiff.viewHistoryItem', (item?: unknown) => this.viewHistoryItem(item)),
      vscode.commands.registerCommand('plasticDiff.historyLoadMore', () => this.historyView.loadMore()),
      vscode.commands.registerCommand('plasticDiff.refreshHistory', () => this.historyView.reload()),
      vscode.commands.registerCommand('plasticDiff.refresh', () => this.refresh()),
      vscode.commands.registerCommand('plasticDiff.clearCache', async () => {
        await clearContentCache();
        vscode.window.showInformationMessage('Plastic SCM: content cache cleared.');
      }),
      vscode.commands.registerCommand('plasticDiff.openFile', (r: MultiDiffResourceState) => {
        vscode.window.showTextDocument(r.resourceUri);
      }),
      vscode.commands.registerCommand('plasticDiff.openBaseRevision', (r: MultiDiffResourceState) => {
        if (r.multiDiffEditorOriginalUri) {
          vscode.commands.executeCommand('vscode.open', r.multiDiffEditorOriginalUri);
        }
      }),
      vscode.commands.registerCommand('plasticDiff.openActiveFile', async () => {
        const uri = vscode.window.activeTextEditor?.document.uri;
        if (!uri) return;
        const target = uri.scheme === 'plastic'
          ? vscode.Uri.file(parsePlasticUri(uri).path)
          : uri.scheme === 'file'
            ? uri
            : undefined;
        if (!target) return;
        await vscode.window.showTextDocument(target, { preview: false });
      }),
      vscode.commands.registerCommand('plasticDiff.openActiveBaseRevision', async () => {
        const uri = vscode.window.activeTextEditor?.document.uri;
        if (!uri || uri.scheme !== 'plastic') return;
        await vscode.commands.executeCommand('vscode.open', uri);
      }),
      vscode.commands.registerCommand('plasticDiff.openDiff', (r: MultiDiffResourceState) => {
        if (r.command) {
          vscode.commands.executeCommand(r.command.command, ...(r.command.arguments ?? []));
        }
      }),
      vscode.commands.registerCommand('plasticDiff.revertChange', (...args: unknown[]) => this.revertChange(args)),
      vscode.commands.registerCommand('plasticDiff.copyPath', (r: MultiDiffResourceState) => {
        vscode.env.clipboard.writeText(r.resourceUri.fsPath);
      }),
      vscode.commands.registerCommand('plasticDiff.filterChanges', () => this.showFilterQuickPick()),
      vscode.commands.registerCommand('plasticDiff.clearIdenticalPending', () => this.clearIdenticalPending()),
      vscode.commands.registerCommand('plasticDiff.clearPrivateLeftovers', () => this.clearPrivateLeftovers()),
    );

    this.disposables.push(vscode.window.registerFileDecorationProvider(this));
    this.disposables.push(this._onDidChangeDecorations);

    void this.closeRestoredMultiDiffTabs();
    this.setupAutoRefresh();
    this.disposables.push(
      vscode.window.tabGroups.onDidChangeTabs(e => {
        for (const tab of e.closed) {
          if (tab.label?.startsWith('Plastic SCM: Changes')) {
            this._multiDiffOpen = false;
            this.lastOpenedMultiDiffFingerprint = undefined;
            break;
          }
        }
      })
    );
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('plasticDiff.autoRefreshInterval')) {
          this.setupAutoRefresh();
        }
      })
    );

    this.refresh('startup');
  }

  private async closeRestoredMultiDiffTabs(): Promise<void> {
    const staleTabs: vscode.Tab[] = [];
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (tab.label?.startsWith('Plastic SCM: Changes')) {
          staleTabs.push(tab);
        }
      }
    }

    if (staleTabs.length === 0) {
      return;
    }

    await vscode.window.tabGroups.close(staleTabs, true);
    logDiag(`[activate] closed ${staleTabs.length} restored Plastic SCM multi-diff tab(s)`);
  }

  private setupAutoRefresh(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    const interval = vscode.workspace
      .getConfiguration('plasticDiff')
      .get<number>('autoRefreshInterval', 10000);
    if (interval > 0) {
      this.refreshTimer = setInterval(() => this.refresh('auto'), interval);
    }
  }

  /** Single-flight refresh — concurrent callers share the in-flight promise. */
  async refresh(trigger: 'auto' | 'manual' | 'startup' | 'config' | 'filter' | 'cleanup' = 'manual'): Promise<void> {
    if (this.mutating && trigger === 'auto') {
      logDiag('[refresh] skip auto during pending mutation');
      return;
    }
    if (this.refreshInflight) {
      logDiag(`[refresh] join inflight (trigger=${trigger})`);
      return this.refreshInflight;
    }
    logDiag(`[refresh] ──── begin (trigger=${trigger}) ────`);
    this.refreshInflight = vscode.window.withProgress(
      { location: vscode.ProgressLocation.SourceControl },
      () => this.doRefresh(trigger)
    ).then(() => {}, (e) => { logDiag(`[refresh] progress error: ${e?.message}`); }) as Promise<void>;
    this.refreshInflight = this.refreshInflight.finally(() => {
      this.refreshInflight = undefined;
    });
    return this.refreshInflight;
  }

  /** Refresh only lists pending changes. Historical file content is fetched lazily
   *  when VS Code asks for the original side of an opened diff. */
  private async doRefresh(trigger: 'auto' | 'manual' | 'startup' | 'config' | 'filter' | 'cleanup'): Promise<void> {
    const t0 = Date.now();
    try {
      const tInfoStart = Date.now();
      const info = await getWorkspaceInfo(this.workspaceRoot);
      logDiag(`[refresh] stage0 info: ${Date.now() - tInfoStart}ms (cs=${info?.changeset} branch=${info?.branch})`);
      const baseCs = info?.changeset ?? 0;
      const branch = info?.branch ?? '';

      const tRawStart = Date.now();
      const raw = await getPendingChangesRaw(this.workspaceRoot, baseCs);
      logDiag(`[refresh] status: ${Date.now() - tRawStart}ms (${raw.length} items)`);
      this.lastRawChanges = raw;

      const filtered = this.applyCheapFilters(raw);
      this.commitSnapshot(filtered, baseCs, branch);
      void this.historyView.sync(branch, baseCs, trigger !== 'auto');

      if (this._multiDiffOpen) {
        const nextFingerprint = this.buildMultiDiffFingerprint(this.lastSnapshot);
        if (this.lastSnapshot.changes.length === 0) {
          logDiag(`[refresh] multi-diff open but snapshot is empty — closing stale tab (trigger=${trigger})`);
          await this.closeOpenMultiDiffTabs();
        } else if (this.lastOpenedMultiDiffFingerprint !== nextFingerprint) {
          logDiag(`[refresh] multi-diff open — latest snapshot available; not reopening during refresh`);
        } else {
          logDiag(`[refresh] multi-diff open but snapshot unchanged — skip reopen (trigger=${trigger})`);
        }
      }

      logDiag(`[refresh] ──── done in ${Date.now() - t0}ms ────`);
    } catch (err: any) {
      logDiag(`[refresh] FAIL: ${err.message}`);
      console.error('[PlasticDiff]', err.message);
    }
  }

  /** Atomic snapshot commit + SCM UI update. */
  private commitSnapshot(
    changes: PlasticChange[],
    baseCs: number,
    branch: string,
  ): void {
    this.lastSnapshot = { changes, baseCs, branch, time: Date.now() };
    this.addedGroup.resourceStates = changes
      .filter(c => c.status === ChangeStatus.Added)
      .map(c => this.toResourceState(c, baseCs));
    this.changedGroup.resourceStates = changes
      .filter(c => c.status === ChangeStatus.Changed || c.status === ChangeStatus.Moved)
      .map(c => this.toResourceState(c, baseCs));
    this.deletedGroup.resourceStates = changes
      .filter(c => c.status === ChangeStatus.Deleted)
      .map(c => this.toResourceState(c, baseCs));
    this.privateGroup.resourceStates = changes
      .filter(c => c.status === ChangeStatus.Private)
      .map(c => this.toResourceState(c, baseCs));
    this.sourceControl.count = changes.length;
    this.sourceControl.statusBarCommands = branch ? [
      { title: `$(git-branch) ${branch}`, command: 'plasticDiff.refresh', tooltip: 'Plastic SCM — click to refresh' },
      { title: `$(git-commit) cs:${baseCs}`, command: 'plasticDiff.viewAllChanges', tooltip: 'Click to open multi-diff' },
    ] : [
      { title: `$(git-commit) cs:${baseCs}`, command: 'plasticDiff.viewAllChanges', tooltip: 'Click to open multi-diff' },
    ];

    // Rebuild changeByPath for quickDiffProvider and FileDecorationProvider
    this.changeByPath.clear();
    for (const c of changes) {
      if (c.status === ChangeStatus.Moved) {
        this.changeByPath.set(this.absOf(c.path), c);
      } else {
        this.changeByPath.set(this.absOf(c.path), c);
      }
    }
    this._onDidChangeDecorations.fire(undefined);

    logDiag(`[refresh] committed snapshot: ${changes.length} items baseCs=${baseCs}`);
  }

  private applyCheapFilters(changes: PlasticChange[]): PlasticChange[] {
    const cfg = vscode.workspace.getConfiguration('plasticDiff');
    let result = changes.filter(c => !c.checkoutOnly);
    if (result.length !== changes.length) {
      logDiag(`[refresh] checkout-only: ${result.length} kept, ${changes.length - result.length} hidden from SCM`);
    }

    if (cfg.get<boolean>('hidePureRenames', true)) {
      const before = result.length;
      result = result.filter(c => !(c.status === ChangeStatus.Moved && !c.contentChanged));
      logDiag(`[refresh] pure-rename: ${result.length} kept, ${before - result.length} dropped`);
    }

    if (cfg.get<boolean>('hideMetaFiles', true)) {
      const before = result.length;
      result = result.filter(c => !c.path.toLowerCase().endsWith('.meta'));
      logDiag(`[refresh] meta: ${result.length} kept, ${before - result.length} dropped`);
    }

    return result;
  }

  private buildMultiDiffFingerprint(snap: typeof this.lastSnapshot): string {
    return JSON.stringify({
      baseCs: snap.baseCs,
      branch: snap.branch,
      changes: snap.changes.map(c => ({
        status: c.status,
        path: c.path,
        oldPath: c.oldPath ?? '',
        contentChanged: c.contentChanged ?? false,
      })),
    });
  }

  private async revealOpenMultiDiffTab(): Promise<boolean> {
    await this.openMultiDiffEditor(
      this.lastSnapshot.changes.map(c => this.diffUris(c, `cs:${this.lastSnapshot.baseCs}`, null)),
      `Plastic SCM: Changes (${this.lastSnapshot.branch || 'unknown'})`,
    );
    return true;
  }

  private async openMultiDiffEditor(
    resources: DiffUris[],
    title: string,
  ): Promise<void> {
    await vscode.commands.executeCommand('_workbench.openMultiDiffEditor', {
      multiDiffSourceUri: this.multiDiffSourceUri,
      title,
      resources,
    });
  }

  // ---------- Path / URI helpers ----------

  private absOf(p: string): string {
    return path.isAbsolute(p) ? p : path.join(this.workspaceRoot, p);
  }

  /**
   * Build (originalUri, modifiedUri) for a change.
   *
   * @param originalRef   Revision spec for the "before" side (e.g. "cs:42").
   * @param modifiedRef   Revision spec for the "after" side, or `null` to use
   *                      the live workspace file (pending-change view).
   *
   * Semantics mirror Git:
   *   Added    → EMPTY ← modified
   *   Deleted  → original ← EMPTY
   *   Changed  → original ← modified
   *   Moved    → original@oldPath ← modified@newPath
   */
  private diffUris(
    change: PlasticChange,
    originalRef: string,
    modifiedRef: string | null,
  ): DiffUris {
    const absPath = this.absOf(change.path);
    const oldAbs = change.oldPath ? this.absOf(change.oldPath) : absPath;

    const originalUri = (change.status === ChangeStatus.Added || change.status === ChangeStatus.Private)
      ? toPlasticUri(absPath, EMPTY_REF)
      : toPlasticUri(oldAbs, originalRef);

    const modifiedUri = change.status === ChangeStatus.Deleted
      ? toPlasticUri(absPath, EMPTY_REF)
      : (modifiedRef === null
          ? vscode.Uri.file(absPath)
          : toPlasticUri(absPath, modifiedRef));

    return { originalUri, modifiedUri };
  }

  private diffTitle(change: PlasticChange, absPath: string): string {
    const base = path.basename(absPath);
    switch (change.status) {
      case ChangeStatus.Added:   return `${base} (Added)`;
      case ChangeStatus.Private: return `${base} (Private — Untracked)`;
      case ChangeStatus.Deleted: return `${base} (Deleted)`;
      case ChangeStatus.Moved: {
        const oldBase = change.oldPath ? path.basename(change.oldPath) : undefined;
        const suffix = change.contentChanged ? ' [+M]' : '';
        return oldBase && oldBase !== base
          ? `${oldBase} → ${base}${suffix}`
          : `${base} (Moved${change.contentChanged ? ' + Modified' : ''})`;
      }
      default:                   return `${base} (Plastic SCM)`;
    }
  }

  // ---------- Resource state (single-click SCM list) ----------

  private toResourceState(change: PlasticChange, baseCs: number): MultiDiffResourceState {
    const absPath = this.absOf(change.path);
    const resourceUri = vscode.Uri.file(absPath);
    const { originalUri, modifiedUri } = this.diffUris(change, `cs:${baseCs}`, null);

    return {
      resourceUri,
      contextValue: `plastic:${change.status}`,
      decorations: {
        strikeThrough: change.status === ChangeStatus.Deleted,
        tooltip: this.statusLabel(change),
        iconPath: this.statusIcon(change.status),
      },
      command: {
        title: 'Open Diff',
        command: 'vscode.diff',
        arguments: [originalUri, modifiedUri, this.diffTitle(change, absPath)],
      },
      // Proposed multi-diff API — available on recent VSCode versions
      multiDiffEditorOriginalUri: originalUri,
      multiFileDiffEditorModifiedUri: modifiedUri,
    };
  }

  // ---------- Commands ----------

  private async closeOpenMultiDiffTabs(): Promise<void> {
    const victims: vscode.Tab[] = [];
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (tab.label?.startsWith('Plastic SCM: Changes')) {
          victims.push(tab);
        }
      }
    }
    if (victims.length > 0) {
      await vscode.window.tabGroups.close(victims, true);
    }
    this._multiDiffOpen = false;
    this.lastOpenedMultiDiffFingerprint = undefined;
  }

  private isPlasticMultiDiffActive(): boolean {
    return vscode.window.tabGroups.activeTabGroup.activeTab?.label?.startsWith('Plastic SCM: Changes') === true;
  }

  private async revertChange(args: unknown[]): Promise<void> {
    const targets = this.collectRevertTargets(args);
    logDiag(`[scm] revert targets=${targets.length} seeds=${this.collectRevertSeeds(args).length}`);
    if (targets.length === 0) {
      vscode.window.showErrorMessage('Plastic SCM: This change cannot be reverted from here.');
      return;
    }

    const folderLabel = this.revertFolderLabel(args, targets);
    const isRestore = targets.length === 1 && targets[0].status === ChangeStatus.Deleted;
    const isUndoAdd = targets.length === 1 && targets[0].status === ChangeStatus.Added;
    const singleName = path.basename(targets[0].path);
    const message = targets.length === 1
      ? (isRestore
        ? `Are you sure you want to restore '${singleName}'?`
        : isUndoAdd
          ? `Are you sure you want to undo add for '${singleName}'?`
          : `Are you sure you want to discard changes in '${singleName}'?`)
      : `Are you sure you want to discard ${targets.length} changes${folderLabel ? ` in '${folderLabel}'` : ''}?`;
    const confirm = targets.length === 1
      ? (isRestore ? 'Restore File' : isUndoAdd ? 'Undo Add' : 'Discard File')
      : 'Discard All';

    const pick = await vscode.window.showWarningMessage(message, { modal: true }, confirm);
    if (pick !== confirm) {
      return;
    }

    try {
      this.mutating = true;
      if (this.refreshInflight) {
        await this.refreshInflight;
      }
      const prevSnapshotTime = this.lastSnapshot.time;
      const wasActiveMultiDiff = this.isPlasticMultiDiffActive();
      const result = await undoPendingPaths(this.workspaceRoot, targets.map(c => c.path));
      if (result.undone.length === 0 && result.failed.length > 0) {
        throw new Error(result.failed[0].error);
      }
      await this.refresh();
      if (this.lastSnapshot.time <= prevSnapshotTime) {
        vscode.window.showWarningMessage('Plastic SCM: Change was reverted, but refresh did not complete. Refresh once more.');
        return;
      }
      if (this._multiDiffOpen) {
        if (this.lastSnapshot.changes.length === 0) {
          await this.closeOpenMultiDiffTabs();
        } else if (!wasActiveMultiDiff) {
          await this.closeOpenMultiDiffTabs();
        }
      }
      if (result.failed.length > 0) {
        vscode.window.showWarningMessage(
          `Plastic SCM: Discarded ${result.undone.length} changes, ${result.failed.length} failed.`,
        );
      }
    } catch (err: any) {
      const label = folderLabel || path.basename(targets[0].path);
      vscode.window.showErrorMessage(`Plastic SCM: Failed to revert '${label}': ${err.message}`);
    } finally {
      this.mutating = false;
    }
  }

  private revertFolderLabel(args: unknown[], targets: PlasticChange[]): string | undefined {
    if (targets.length < 2) {
      return undefined;
    }
    const seeds = this.collectRevertSeeds(args);
    if (seeds.length === 1) {
      return path.basename(seeds[0]);
    }
    return undefined;
  }

  private collectRevertSeeds(args: unknown[]): string[] {
    const seeds: string[] = [];
    const visit = (arg: unknown): void => {
      if (!arg) {
        return;
      }
      if (Array.isArray(arg)) {
        arg.forEach(visit);
        return;
      }
      const uri = this.asFileUri(arg);
      if (uri) {
        seeds.push(uri.fsPath);
      }
    };
    args.forEach(visit);
    return seeds;
  }

  private asFileUri(value: unknown): vscode.Uri | undefined {
    if (value instanceof vscode.Uri) {
      return value;
    }
    if (!value || typeof value !== 'object') {
      return undefined;
    }
    const rec = value as { resourceUri?: unknown; uri?: unknown; fsPath?: unknown };
    if (rec.resourceUri instanceof vscode.Uri) {
      return rec.resourceUri;
    }
    if (rec.uri instanceof vscode.Uri) {
      return rec.uri;
    }
    if (typeof rec.fsPath === 'string' && rec.fsPath.length > 0) {
      return vscode.Uri.file(rec.fsPath);
    }
    return undefined;
  }

  private normalizeFsPath(p: string): string {
    return path.resolve(this.absOf(p)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  private isPathUnder(fileAbs: string, folderAbs: string): boolean {
    const file = this.normalizeFsPath(fileAbs);
    const folder = this.normalizeFsPath(folderAbs);
    return file === folder || file.startsWith(`${folder}/`);
  }

  private collectRevertTargets(args: unknown[]): PlasticChange[] {
    const seeds = this.collectRevertSeeds(args);
    const pool = this.lastRawChanges.length > 0 ? this.lastRawChanges : this.lastSnapshot.changes;
    const found = new Map<string, PlasticChange>();

    const add = (change: PlasticChange): void => {
      if (change.status === ChangeStatus.Private) {
        return;
      }
      found.set(this.normalizeFsPath(change.path), change);
    };

    for (const seed of seeds) {
      for (const change of pool) {
        if (this.isPathUnder(this.absOf(change.path), seed)) {
          add(change);
        }
      }
    }

    return [...found.values()];
  }

  /** Open Multi Diff Editor showing all pending changes. */
  async viewAllChanges(forceReopen = false): Promise<void> {
    const t0 = Date.now();
    logDiag(`[scm] ──── viewAllChanges begin ────`);

    // If no snapshot exists yet (first activation before any refresh finished),
    // force an initial refresh so we have something to show.
    if (this.lastSnapshot.time === 0) {
      logDiag(`[scm] no snapshot yet — forcing initial refresh`);
      await this.refresh();
    }

    // Snapshot read once so a refresh cannot change the resources mid-open.
    const snap = this.lastSnapshot;
    const tRefresh = Date.now();

    if (snap.changes.length === 0) {
      logDiag(`[scm] no changes — aborting`);
      vscode.window.showInformationMessage('Plastic SCM: No changes found.');
      return;
    }

    const byStatus = { A: 0, C: 0, D: 0, M: 0, P: 0 };
    for (const c of snap.changes) byStatus[c.status]++;
    logDiag(
      `[scm] using snapshot: ${snap.changes.length} files ` +
      `(A=${byStatus.A} C=${byStatus.C} D=${byStatus.D} M=${byStatus.M} P=${byStatus.P}) baseCs=${snap.baseCs}`
    );

    const resources = snap.changes.map(c =>
      this.diffUris(c, `cs:${snap.baseCs}`, null)
    );
    const tResources = Date.now();
    logDiag(`[scm] built ${resources.length} diff URI pairs in ${tResources - tRefresh}ms`);
    const fingerprint = this.buildMultiDiffFingerprint(snap);

    const title = `Plastic SCM: Changes (${snap.branch || 'unknown'})`;
    let shouldForceReopen = forceReopen;
    if (this._multiDiffOpen && !shouldForceReopen) {
      if (this.lastOpenedMultiDiffFingerprint === fingerprint) {
        logDiag(`[scm] multi-diff already open with identical snapshot — reveal existing tab`);
        await this.revealOpenMultiDiffTab();
        return;
      }
      logDiag(`[scm] multi-diff open with changed snapshot — reopening to show latest view`);
      shouldForceReopen = true;
    }

    if (this._multiDiffOpen && shouldForceReopen) {
      await this.closeOpenMultiDiffTabs();
    }

    logDiag(`[scm] calling _workbench.openMultiDiffEditor`);
    await this.openMultiDiffEditor(resources, title);
    this._multiDiffOpen = true;
    this.lastOpenedMultiDiffFingerprint = fingerprint;
    logDiag(`[scm] ──── viewAllChanges done in ${Date.now() - t0}ms ────`);
  }

  /** View diff between two arbitrary changesets. */
  async viewChangesetDiff(): Promise<void> {
    const fromInput = await vscode.window.showInputBox({
      prompt: 'Source changeset number',
      placeHolder: 'e.g. 42',
    });
    if (!fromInput) return;

    const toInput = await vscode.window.showInputBox({
      prompt: 'Destination changeset number',
      placeHolder: 'e.g. 45',
    });
    if (!toInput) return;

    const fromCs = parseInt(fromInput, 10);
    const toCs = parseInt(toInput, 10);
    if (isNaN(fromCs) || isNaN(toCs)) {
      vscode.window.showErrorMessage('Invalid changeset number.');
      return;
    }

    const changes = await getChangesetDiff(this.workspaceRoot, fromCs, toCs);
    if (changes.length === 0) {
      vscode.window.showInformationMessage(`No differences between cs:${fromCs} and cs:${toCs}.`);
      return;
    }

    const resources = changes.map(c =>
      this.diffUris(c, `cs:${fromCs}`, `cs:${toCs}`)
    );

    await vscode.commands.executeCommand('_workbench.openMultiDiffEditor', {
      title: `Plastic SCM: cs:${fromCs} ↔ cs:${toCs}`,
      resources,
    });
  }

  /** Open the existing multi-diff for a history-list changeset (parent → this cs). */
  async viewHistoryItem(item?: unknown): Promise<void> {
    const parsed = parseHistoryItem(item);
    if (!parsed) {
      vscode.window.showErrorMessage('Plastic SCM: No changeset selected.');
      return;
    }

    const toCs = parsed.id;
    let fromCs = parsed.parentId;
    if (!fromCs) {
      fromCs = await getChangesetParent(this.workspaceRoot, toCs);
    }

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Plastic SCM: cs:${toCs}` },
      async () => {
        const changes = await getChangesetDiff(this.workspaceRoot, fromCs, toCs);
        if (changes.length === 0) {
          vscode.window.showInformationMessage(`Plastic SCM: No changes in cs:${toCs}.`);
          return;
        }

        const originalRef = fromCs && fromCs > 0 ? `cs:${fromCs}` : `cs:${toCs}`;
        const resources = changes.map(c => this.diffUris(c, originalRef, `cs:${toCs}`));
        const subject = (parsed.comment ?? '').split(/\r?\n/).find(l => l.trim())?.trim();
        const title = subject
          ? `Plastic SCM: cs:${toCs} — ${subject}`
          : `Plastic SCM: cs:${toCs}`;
        await vscode.commands.executeCommand('_workbench.openMultiDiffEditor', {
          multiDiffSourceUri: vscode.Uri.parse(`plastic-multi-diff:cs-${toCs}`),
          title,
          resources,
        });
      },
    );
  }

  // ---------- Presentation ----------

  private statusLabel(change: PlasticChange): string {
    if (change.status === ChangeStatus.Moved) {
      const head = change.contentChanged ? 'Moved + Modified' : 'Moved';
      return change.oldPath
        ? `${head}\nFrom: ${change.oldPath}\nTo: ${change.path}`
        : head;
    }
    const labels: Record<ChangeStatus, string> = {
      [ChangeStatus.Added]: 'Added',
      [ChangeStatus.Changed]: 'Changed',
      [ChangeStatus.Moved]: 'Moved',
      [ChangeStatus.Deleted]: 'Deleted',
      [ChangeStatus.Private]: 'Private (Untracked)',
    };
    return labels[change.status] || change.status;
  }

  private statusIcon(status: ChangeStatus): vscode.ThemeIcon {
    switch (status) {
      case ChangeStatus.Added:
        return new vscode.ThemeIcon('diff-added', new vscode.ThemeColor('gitDecoration.addedResourceForeground'));
      case ChangeStatus.Private:
        return new vscode.ThemeIcon('diff-added', new vscode.ThemeColor('gitDecoration.untrackedResourceForeground'));
      case ChangeStatus.Deleted:
        return new vscode.ThemeIcon('diff-removed', new vscode.ThemeColor('gitDecoration.deletedResourceForeground'));
      case ChangeStatus.Moved:
        return new vscode.ThemeIcon('diff-renamed', new vscode.ThemeColor('gitDecoration.renamedResourceForeground'));
      default:
        return new vscode.ThemeIcon('diff-modified', new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'));
    }
  }

  // ---------- QuickDiffProvider ----------

  provideOriginalResource(uri: vscode.Uri): vscode.Uri | undefined {
    if (uri.scheme !== 'file') return undefined;
    const abs = uri.fsPath;
    const change = this.changeByPath.get(abs);
    if (!change) return undefined;
    if (change.status === ChangeStatus.Added) return undefined;
    const basePath = change.oldPath ? this.absOf(change.oldPath) : abs;
    return toPlasticUri(basePath, `cs:${this.lastSnapshot.baseCs}`);
  }

  // ---------- FileDecorationProvider ----------

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== 'file') return undefined;
    const change = this.changeByPath.get(uri.fsPath);
    if (!change) return undefined;
    switch (change.status) {
      case ChangeStatus.Added:
        return { badge: 'A', tooltip: 'Added', color: new vscode.ThemeColor('gitDecoration.addedResourceForeground'), propagate: true };
      case ChangeStatus.Private:
        return { badge: 'U', tooltip: 'Private (Untracked)', color: new vscode.ThemeColor('gitDecoration.untrackedResourceForeground'), propagate: true };
      case ChangeStatus.Changed:
        return { badge: 'M', tooltip: 'Modified', color: new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'), propagate: true };
      case ChangeStatus.Moved:
        return {
          badge: change.contentChanged ? 'R*' : 'R',
          tooltip: change.contentChanged ? 'Moved/Renamed + Modified' : 'Moved/Renamed',
          color: new vscode.ThemeColor('gitDecoration.renamedResourceForeground'),
          propagate: true,
        };
      case ChangeStatus.Deleted:
        return { badge: 'D', tooltip: 'Deleted', color: new vscode.ThemeColor('gitDecoration.deletedResourceForeground'), propagate: true };
    }
  }

  /** One-click: drop Changed files that match head. Success is status-verified. */
  private async clearIdenticalPending(): Promise<void> {
    let scannedCount = 0;
    let identicalFound = 0;
    let clearedCount = 0;
    let leftoverCount = 0;
    let failedSample = '';
    let clearedSample = '';

    this.mutating = true;
    try {
      if (this.refreshInflight) {
        await this.refreshInflight;
      }

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Plastic SCM: clearing identical pending files…',
          cancellable: false,
        },
        async progress => {
          const info = await getWorkspaceInfo(this.workspaceRoot);
          const baseCs = info?.changeset ?? 0;
          const result = await runIdenticalCleanup(
            this.workspaceRoot,
            baseCs,
            message => progress.report({ message }),
          );
          scannedCount = result.scannedCount;
          identicalFound = result.identicalFound;
          clearedCount = result.clearedCount;
          leftoverCount = result.leftoverCount;
          failedSample = result.failedSample;
          clearedSample = result.clearedSample;

          if (this.refreshInflight) {
            await this.refreshInflight;
          }
          await this.refresh('cleanup');
        },
      );
    } finally {
      this.mutating = false;
    }

    if (scannedCount === 0) {
      vscode.window.showInformationMessage('Plastic SCM: No Changed text files to compare.');
      return;
    }
    if (identicalFound === 0) {
      vscode.window.showInformationMessage(
        `Plastic SCM: Scanned ${scannedCount} files — none identical to head.`,
      );
      return;
    }
    if (clearedCount === 0) {
      vscode.window.showErrorMessage(
        `Plastic SCM: Found ${identicalFound} identical files but none were removed from pending.` +
        (failedSample ? ` ${failedSample}` : ''),
      );
      return;
    }
    const sample = clearedSample
      ? ` (${clearedSample}${clearedCount > 1 ? `, +${clearedCount - 1}` : ''})`
      : '';
    const leftoverNote = leftoverCount > 0 ? ` ${leftoverCount} still pending.` : '';
    vscode.window.showInformationMessage(
      `Plastic SCM: Cleared ${clearedCount} identical files from pending${sample}.${leftoverNote}`,
    );
  }

  /** One-click: delete Plastic `.private` / `.private.N` leftovers (and their .meta). */
  private async clearPrivateLeftovers(): Promise<void> {
    let scannedCount = 0;
    let foundCount = 0;
    let clearedCount = 0;
    let leftoverCount = 0;
    let failedSample = '';
    let clearedSample = '';

    this.mutating = true;
    try {
      if (this.refreshInflight) {
        await this.refreshInflight;
      }

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Plastic SCM: deleting .private leftovers…',
          cancellable: false,
        },
        async progress => {
          const info = await getWorkspaceInfo(this.workspaceRoot);
          const baseCs = info?.changeset ?? 0;
          const result = await runPrivateCleanup(
            this.workspaceRoot,
            baseCs,
            message => progress.report({ message }),
          );
          scannedCount = result.scannedCount;
          foundCount = result.foundCount;
          clearedCount = result.clearedCount;
          leftoverCount = result.leftoverCount;
          failedSample = result.failedSample;
          clearedSample = result.clearedSample;

          if (this.refreshInflight) {
            await this.refreshInflight;
          }
          await this.refresh('cleanup');
        },
      );
    } finally {
      this.mutating = false;
    }

    if (scannedCount === 0) {
      vscode.window.showInformationMessage('Plastic SCM: No Private files in pending.');
      return;
    }
    if (foundCount === 0) {
      vscode.window.showInformationMessage(
        `Plastic SCM: Scanned ${scannedCount} Private files — no .private leftovers.`,
      );
      return;
    }
    if (clearedCount === 0) {
      vscode.window.showErrorMessage(
        `Plastic SCM: Found ${foundCount} .private leftovers but none were deleted.` +
        (failedSample ? ` ${failedSample}` : ''),
      );
      return;
    }
    const sample = clearedSample
      ? ` (${clearedSample}${clearedCount > 1 ? `, +${clearedCount - 1}` : ''})`
      : '';
    const leftoverNote = leftoverCount > 0 ? ` ${leftoverCount} still present.` : '';
    vscode.window.showInformationMessage(
      `Plastic SCM: Deleted ${clearedCount} .private leftovers${sample}.${leftoverNote}`,
    );
  }

  // ---------- Filter QuickPick ----------

  private async showFilterQuickPick(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('plasticDiff');
    const items: Array<vscode.QuickPickItem & { key: string }> = [
      {
        key: 'hidePureRenames',
        label: 'Hide Pure Renames (no content change)',
        picked: cfg.get<boolean>('hidePureRenames', true),
      },
      {
        key: 'hideMetaFiles',
        label: 'Hide .meta Files',
        picked: cfg.get<boolean>('hideMetaFiles', true),
      },
    ];

    const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { key: string }>();
    qp.title = 'Plastic SCM: Filter Changes';
    qp.placeholder = 'Toggle filters (checked = hidden)';
    qp.canSelectMany = true;
    qp.items = items;
    qp.selectedItems = items.filter(i => i.picked);

    qp.onDidChangeSelection(selected => {
      const selectedKeys = new Set(selected.map(r => (r as vscode.QuickPickItem & { key: string }).key));
      for (const item of items) {
        const newVal = selectedKeys.has(item.key);
        if (cfg.get<boolean>(item.key) !== newVal) {
          cfg.update(item.key, newVal, vscode.ConfigurationTarget.Workspace);
        }
      }
      this.refresh('filter');
    });

    qp.onDidHide(() => qp.dispose());
    qp.show();
  }

  dispose(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
    }
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

function parseHistoryItem(value: unknown): { id: number; parentId?: number; comment?: string } | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return { id: value };
  }
  if (typeof value === 'string') {
    const m = value.trim().match(/^(?:cs:)?(\d+)$/i);
    if (m) return { id: parseInt(m[1], 10) };
    return undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const rec = value as { id?: unknown; parentId?: unknown; comment?: unknown; cs?: unknown; kind?: unknown };
  if (rec.kind === 'commit' && rec.cs && typeof rec.cs === 'object') {
    return parseHistoryItem(rec.cs);
  }
  const id = typeof rec.id === 'number' ? rec.id
    : typeof rec.id === 'string' ? parseHistoryItem(rec.id)?.id
    : undefined;
  if (!id) return undefined;
  const parentId = typeof rec.parentId === 'number' && rec.parentId > 0 ? rec.parentId : undefined;
  const comment = typeof rec.comment === 'string' ? rec.comment : undefined;
  return { id, parentId, comment };
}
