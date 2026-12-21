import * as vscode from 'vscode';
import { findChangesets, getChangesetDiff, listBranches, logDiag, mergeParents } from './plasticCli';
import { PlasticChange, PlasticChangeset } from './types';

interface HistoryRef {
  id: string;
  name: string;
  revision?: string;
  icon: vscode.ThemeIcon;
}

interface HistoryOptions {
  skip?: number;
  limit?: number | { id?: string };
  historyItemRefs?: readonly string[];
  filterText?: string;
}

interface HistoryChange {
  uri: vscode.Uri;
  originalUri?: vscode.Uri;
  modifiedUri?: vscode.Uri;
}

function branchRef(branch: string): HistoryRef {
  return { id: branch, name: branch, icon: new vscode.ThemeIcon('git-branch') };
}

function revision(id: string): number {
  const value = Number(id);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid Plastic changeset: ' + id);
  return value;
}

export class PlasticHistoryProvider implements vscode.Disposable {
  readonly id = 'plastic';
  private readonly currentChanged = new vscode.EventEmitter<void>();
  private readonly refsChanged = new vscode.EventEmitter<{
    added: HistoryRef[]; removed: HistoryRef[]; modified: HistoryRef[]; silent: boolean;
  }>();
  readonly onDidChangeCurrentHistoryItemRefs = this.currentChanged.event;
  readonly onDidChangeHistoryItemRefs = this.refsChanged.event;
  currentHistoryItemRef?: HistoryRef;
  private branches: Awaited<ReturnType<typeof listBranches>> = [];
  private readonly cursors = new Map<number, number>();
  private filter = '';

  constructor(
    readonly root: string,
    private readonly toChange: (change: PlasticChange, from: number, to: number) => HistoryChange,
  ) {}

  sync(branch: string, head: number, force: boolean): void {
    const current = this.currentHistoryItemRef;
    if (current?.name !== branch || current.revision !== String(head)) {
      this.currentHistoryItemRef = branch ? { ...branchRef(branch), id: 'workspace', revision: String(head) } : undefined;
      this.currentChanged.fire();
    } else if (force) {
      this.refsChanged.fire({ added: [], removed: [], modified: [current], silent: false });
    }
  }

  async provideHistoryItemRefs(ids?: string[]) {
    const branches = await listBranches(this.root);
    const selected = ids && new Set(ids);
    return branches.filter(b => !selected || selected.has(b.name)).map(b => branchRef(b.name));
  }

  async read(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1001) throw new RangeError('Invalid history limit');
    const items = await findChangesets(this.root, { limit });
    return this.toHistoryItems(items, [], false);
  }

  async provideHistoryItems(options: HistoryOptions, token: vscode.CancellationToken) {
    const refs = options.historyItemRefs ?? [];
    const selected = new Set(refs.filter(ref => ref.startsWith('/')));
    const search = options.filterText?.trim();
    const skip = options.skip ?? 0;
    const tips = skip ? this.branches : await listBranches(this.root);
    if (token.isCancellationRequested) return [];
    const all = selected.size === tips.length && tips.every(b => selected.has(b.name));
    const branches = all ? [] : [...selected];
    const filter = JSON.stringify([branches, search]);
    const before = filter === this.filter ? this.cursors.get(skip) : undefined;
    const limit = typeof options.limit === 'number' ? options.limit : 50;
    const items = await findChangesets(this.root, { branches, search, before, limit, skip: before ? 0 : skip });
    if (token.isCancellationRequested || !items.length) return [];
    const result = await this.toHistoryItems(items, tips);
    if (token.isCancellationRequested) return [];
    if (!search) {
      this.branches = tips;
      if (!skip || this.filter !== filter) this.cursors.clear();
      this.filter = filter;
      this.cursors.set(skip + items.length, items[items.length - 1].id);
    }
    logDiag(`[graph] ${items.length} changesets, skip=${skip} branches=${branches.length}`);
    return result;
  }

  private async toHistoryItems(items: PlasticChangeset[], tips = this.branches, includeBranch = true) {
    const merges = await mergeParents(this.root, items);
    return items.map(cs => {
      const parents = new Set(cs.parentId ? [cs.parentId] : []);
      for (const source of merges.get(cs.id) ?? []) parents.add(source);
      const id = String(cs.id);
      const current = this.currentHistoryItemRef;
      const references: HistoryRef[] = [];
      if (id === current?.revision) {
        references.push({ ...current, name: 'Workspace · ' + current.name.split('/').at(-1), icon: new vscode.ThemeIcon('target') });
      }
      const atWorkspace = id === current?.revision && cs.branch === current.name;
      if (!atWorkspace && tips.some(b => b.revision === id && b.name === cs.branch)) {
        references.push(branchRef(cs.branch));
      }
      return {
        id, displayId: 'cs:' + id, parentIds: Array.from(parents, String), branch: cs.branch,
        subject: cs.comment.split(/\r?\n/, 1)[0] || 'cs:' + id,
        message: includeBranch ? cs.comment + '\n\n' + cs.branch : cs.comment,
        author: cs.owner, timestamp: cs.date.getTime(), references,
      };
    });
  }

  async provideHistoryItemChanges(id: string, parent?: string) {
    const to = revision(id);
    const from = parent === undefined ? 0 : revision(parent);
    const changes = await getChangesetDiff(this.root, from, to);
    logDiag(`[graph] cs:${from} → cs:${to}, ${changes.length} files`);
    return changes.map(change => this.toChange(change, from, to));
  }

  async resolveHistoryItem(id: string) {
    const items = await findChangesets(this.root, { id: revision(id), limit: 1 });
    return (await this.toHistoryItems(items))[0];
  }

  async resolveHistoryItemChatContext(id: string) {
    return (await this.resolveHistoryItem(id))?.message;
  }

  resolveHistoryItemRefsCommonAncestor() {
    return undefined;
  }

  dispose(): void {
    this.currentChanged.dispose();
    this.refsChanged.dispose();
  }
}
