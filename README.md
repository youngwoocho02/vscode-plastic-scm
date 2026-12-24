# Plastic SCM for VS Code

[한국어](README.ko.md)

Review Unity Version Control (Plastic SCM) changes in VS Code’s **Source Control** view. Select one file to compare it with its base revision, or scroll through the entire change set in a single editor.

![Three pending files in Source Control and a side-by-side diff of historyProvider.ts](docs/images/multi-diff.png)

## Install

1. [Download the latest VSIX](https://github.com/youngwoocho02/vscode-plastic-scm/releases/latest/download/plastic-scm-diff-viewer.vsix).
2. In VS Code 1.86 or later, open the Command Palette (`Ctrl+Shift+P` on Windows and Linux, `Cmd+Shift+P` on macOS).
3. Run **Extensions: Install from VSIX…** and select `plastic-scm-diff-viewer.vsix`.

## Review pending changes

Open a Plastic workspace and select **Source Control**. The extension uses the `cm` command on your PATH. Set `plasticDiff.cmPath` if the executable lives elsewhere.

- Run **View All Changes (Multi Diff)** to review pending files together. Collapse each diff as you finish it.
- Select an image to compare both versions side by side. An added or deleted image opens on its own. **View All Changes** lists images without a preview; choose **Open Diff** on a modified one to see it.
- Use **Filter Changes…** to narrow the list. Unity `.meta` files and moves with unchanged content are hidden by default. Turn off `plasticDiff.hideMetaFiles` or `plasticDiff.hidePureRenames` to include them.
- The list refreshes every 10 seconds. Set `plasticDiff.autoRefreshInterval` in milliseconds, or use `0` for manual refresh. File contents load when you open a diff.

## Explore history

Run **View Changeset Diff** and enter two changeset numbers, such as `42` and `45`, to compare those revisions. To follow branches and merges, choose a layout.

- **Source Control Graph** shows history and merges in VS Code’s sidebar. For the native graph, open **Preferences: Configure Runtime Arguments**, add `fedtop.plastic-scm-diff-viewer` to the `enable-proposed-api` array, then restart VS Code. Without [proposed API access](https://code.visualstudio.com/api/advanced-topics/using-proposed-api), use the branch history list.
- [Horizontal Branch Graph](https://github.com/youngwoocho02/vscode-horizontal-branch-graph) opens a separate editor with a row for each branch. Select a changeset to inspect its files or double-click it to open all changes.
