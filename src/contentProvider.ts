import * as vscode from 'vscode';
import { EMPTY_REF } from './types';
import { parsePlasticUri } from './plasticUri';
import { getFileContentBuffer, logDiag } from './plasticCli';

/**
 * Serves `plastic://` URIs as read-only files.
 *
 * Diff editors read the "before" side of a change through this provider.
 * Bytes reach VS Code untouched, so it can decode text and preview images.
 * The URI holds the file path and a `ref` query parameter:
 *   - ref = "cs:N" → fetched via `cm cat path#cs:N`
 *   - ref = EMPTY_REF → empty file (Git-style added/deleted diff)
 */
export class PlasticContentProvider implements vscode.FileSystemProvider {
  // A changeset never changes, so there is nothing to report.
  readonly onDidChangeFile = new vscode.EventEmitter<vscode.FileChangeEvent[]>().event;

  constructor(private readonly workspaceRoot: string) {}

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const { path, ref } = parsePlasticUri(uri);
    if (ref === EMPTY_REF) {
      logDiag(`[provider] EMPTY ${path}`);
      return new Uint8Array();
    }
    const t0 = Date.now();
    const content = await getFileContentBuffer(this.workspaceRoot, path, ref);
    const dt = Date.now() - t0;
    logDiag(`[provider] ${path}#${ref} → ${content.length}B in ${dt}ms`);
    return content;
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const { length } = await this.readFile(uri);
    return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: length };
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  readDirectory(uri: vscode.Uri): never { throw vscode.FileSystemError.NoPermissions(uri); }
  createDirectory(uri: vscode.Uri): never { throw vscode.FileSystemError.NoPermissions(uri); }
  writeFile(uri: vscode.Uri): never { throw vscode.FileSystemError.NoPermissions(uri); }
  delete(uri: vscode.Uri): never { throw vscode.FileSystemError.NoPermissions(uri); }
  rename(uri: vscode.Uri): never { throw vscode.FileSystemError.NoPermissions(uri); }
}
