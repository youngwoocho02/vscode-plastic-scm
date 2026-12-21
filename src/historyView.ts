import * as vscode from 'vscode';
import { PlasticChangeset } from './types';
import { findChangesets, logDiag } from './plasticCli';

type HistoryNode =
  | { kind: 'commit'; cs: PlasticChangeset }
  | { kind: 'more' }
  | { kind: 'message'; text: string };

function firstLine(text: string): string {
  return text.split(/\r?\n/).find(line => line.trim())?.trim() ?? '';
}

function formatRelativeTime(date: Date, fallback: string): string {
  if (Number.isNaN(date.getTime())) return fallback || '';
  const sec = Math.round((Date.now() - date.getTime()) / 1000);
  if (sec < 45) return 'just now';
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  if (day < 30) return `${day}d ago`;
  return date.toLocaleDateString();
}

export class PlasticHistoryView implements vscode.TreeDataProvider<HistoryNode>, vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private readonly treeView: vscode.TreeView<HistoryNode>;
  private items: PlasticChangeset[] = [];
  private hasMore = false;
  private request = 0;
  private loading = false;
  private error: string | undefined;
  private branch = '';
  private headCs = 0;

  constructor(private readonly workspaceRoot: string) {
    this.treeView = vscode.window.createTreeView('plastic.history', {
      treeDataProvider: this,
    });
    this.disposables.push(this.treeView, this._onDidChangeTreeData,
      this.treeView.onDidChangeVisibility(e => {
        if (e.visible && this.branch && !this.loading) void this.reload();
      }),
      vscode.commands.registerCommand('plasticDiff.historyLoadMore', () => this.loadMore()),
      vscode.commands.registerCommand('plasticDiff.refreshHistory', () => this.reload()));
    void vscode.commands.executeCommand('setContext', 'plasticDiff.active', true);
  }

  getTreeItem(node: HistoryNode): vscode.TreeItem {
    if (node.kind === 'message') {
      return new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None);
    }
    if (node.kind === 'more') {
      const item = new vscode.TreeItem('Load more…', vscode.TreeItemCollapsibleState.None);
      item.command = {
        title: 'Load more',
        command: 'plasticDiff.historyLoadMore',
      };
      item.iconPath = new vscode.ThemeIcon('ellipsis');
      return item;
    }

    const subject = firstLine(node.cs.comment) || `cs:${node.cs.id}`;
    const item = new vscode.TreeItem(subject, vscode.TreeItemCollapsibleState.None);
    const when = formatRelativeTime(node.cs.date, node.cs.dateText);
    item.description = [node.cs.owner, when].filter(Boolean).join(' · ');
    item.tooltip = [
      `cs:${node.cs.id}`,
      node.cs.branch,
      node.cs.owner,
      node.cs.dateText || node.cs.date.toLocaleString(),
      '',
      node.cs.comment || '(no comment)',
    ].filter(line => line !== undefined).join('\n');
    item.iconPath = new vscode.ThemeIcon('git-commit');
    item.contextValue = 'plasticHistoryCommit';
    item.command = {
      title: 'View Changes',
      command: 'plasticDiff.viewHistoryItem',
      arguments: [node.cs],
    };
    return item;
  }

  getChildren(node?: HistoryNode): HistoryNode[] {
    if (node) return [];
    if (this.loading && this.items.length === 0) {
      return [{ kind: 'message', text: 'Loading history…' }];
    }
    if (this.error && this.items.length === 0) {
      return [{ kind: 'message', text: this.error }];
    }
    if (this.items.length === 0) {
      return [{ kind: 'message', text: this.branch ? 'No changesets on this branch.' : 'History not loaded yet.' }];
    }
    const rows: HistoryNode[] = this.items.map(cs => ({ kind: 'commit', cs }));
    if (this.hasMore) rows.push({ kind: 'more' });
    return rows;
  }

  async sync(branch: string, headCs: number, force = false): Promise<void> {
    const changed = this.branch !== branch || this.headCs !== headCs;
    this.branch = branch;
    this.headCs = headCs;
    this.treeView.description = branch ? `${branch} · cs:${headCs}` : undefined;
    if (force || changed) {
      if (this.treeView.visible) await this.reload();
      else {
        this.request++;
        this.loading = false;
        this.items = [];
      }
    }
  }

  async reload(): Promise<void> {
    if (!this.branch) {
      this.request++;
      this.loading = false;
      this.items = [];
      this.hasMore = false;
      this.error = undefined;
      this._onDidChangeTreeData.fire();
      return;
    }
    await this.fetch(false);
  }

  async loadMore(): Promise<void> {
    if (!this.hasMore || this.loading) return;
    await this.fetch(true);
  }

  private async fetch(append: boolean): Promise<void> {
    const request = ++this.request;
    this.loading = true;
    this.error = undefined;
    if (!append) this._onDidChangeTreeData.fire();
    const pageSize = vscode.workspace.getConfiguration('plasticDiff').get<number>('historyPageSize', 50);
    const branch = this.branch;
    try {
      const page = await findChangesets(this.workspaceRoot, {
        branches: [branch], limit: pageSize,
        before: append ? this.items.at(-1)?.id : undefined,
      });
      if (request !== this.request) return;
      this.items = append ? [...this.items, ...page] : page;
      this.hasMore = page.length >= pageSize;
      logDiag(`[history] list ${this.items.length} items branch=${this.branch}`);
    } catch (err: any) {
      if (request !== this.request) return;
      this.error = `Failed to load history: ${err?.message ?? err}`;
      if (!append) this.items = [];
      logDiag(`[history] ${this.error}`);
    } finally {
      if (request === this.request) {
        this.loading = false;
        this._onDidChangeTreeData.fire();
      }
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
