import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

const PURPLE = '#a371f7';

// Gutter icons render in the glyph margin, left of the line numbers. VS Code's
// own green/blue/red bars sit right of the line numbers, so the two never overlap.
// The SVG is taller than a line so the bars join into one continuous stripe.
const BAR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="40"><rect width="4" height="40" fill="${PURPLE}"/></svg>`;

// The subset of the built-in git extension's API that we use.
// Full definition: https://github.com/microsoft/vscode/blob/main/extensions/git/src/api/git.d.ts
interface GitRepository {
  state: { onDidChange: vscode.Event<void> };
}
interface GitApi {
  repositories: GitRepository[];
  onDidOpenRepository: vscode.Event<GitRepository>;
}

// View > Output > "Branch Gutter". Debug lines are hidden unless the level is
// set to Debug (gear icon in the Output panel, or "Developer: Set Log Level").
const log = vscode.window.createOutputChannel('Branch Gutter', { log: true });

export async function activate(context: vscode.ExtensionContext) {
  log.info('Activated');
  context.subscriptions.push(log);

  const decoration = vscode.window.createTextEditorDecorationType({
    gutterIconPath: vscode.Uri.parse(`data:image/svg+xml,${encodeURIComponent(BAR_SVG)}`),
    overviewRulerColor: PURPLE,
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  context.subscriptions.push(decoration);

  const refreshVisible = () => {
    for (const editor of vscode.window.visibleTextEditors) {
      refresh(editor, decoration);
    }
  };

  // Repository state changes cover commits, checkouts and saves, whether they
  // happen in VS Code or in a terminal.
  const gitExtension = vscode.extensions.getExtension('vscode.git')!;
  const git: GitApi = (await gitExtension.activate()).getAPI(1);
  const watch = (repo: GitRepository) =>
    context.subscriptions.push(repo.state.onDidChange(refreshVisible));
  git.repositories.forEach(watch);

  context.subscriptions.push(
    git.onDidOpenRepository(watch),
    vscode.window.onDidChangeVisibleTextEditors(refreshVisible),
    vscode.workspace.onDidSaveTextDocument(refreshVisible),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('branchGutter')) {
        refreshVisible();
      }
    }),
  );

  refreshVisible();
}

async function refresh(editor: vscode.TextEditor, decoration: vscode.TextEditorDecorationType) {
  const uri = editor.document.uri;
  if (uri.scheme !== 'file') {
    return; // Diff views, output panels, untitled buffers, etc.
  }
  try {
    const lines = await linesCommittedOnBranch(uri.fsPath);
    log.debug(`${uri.fsPath}: ${lines.length} committed line(s) marked`);
    editor.setDecorations(decoration, lines.map((line) => new vscode.Range(line, 0, line, 0)));
  } catch (error) {
    // Not a git repo, base branch doesn't exist, etc. Show nothing, but say why.
    log.warn(`${uri.fsPath}: ${error instanceof Error ? error.message : error}`);
    editor.setDecorations(decoration, []);
  }
}

/**
 * Lines (0-based, in the file as saved on disk) that were committed on this
 * branch since it split from the base branch.
 *
 * Both diffs compare against the working file, so their line numbers line up
 * with what's on screen. Lines changed since the merge-base, minus lines
 * changed since HEAD, are the ones that are both changed and committed.
 */
async function linesCommittedOnBranch(filePath: string): Promise<number[]> {
  const cwd = path.dirname(filePath);
  const baseBranch = vscode.workspace.getConfiguration('branchGutter').get<string>('baseBranch', 'main');

  // The commit where this branch split from the base. Diffing against the tip
  // of the base instead would also show commits merged into it since then.
  const { stdout } = await run('git', ['merge-base', baseBranch, 'HEAD'], { cwd });
  const mergeBase = stdout.trim();
  log.debug(`${filePath}: merge-base with ${baseBranch} is ${mergeBase}`);

  const changedOnBranch = await changedLines(mergeBase, filePath, cwd);
  const uncommitted = await changedLines('HEAD', filePath, cwd);
  return [...changedOnBranch].filter((line) => !uncommitted.has(line));
}

/** Lines (0-based) in the working file that differ from `ref`. */
async function changedLines(ref: string, filePath: string, cwd: string): Promise<Set<number>> {
  // --unified=0 drops context lines, so each hunk header covers only changed lines.
  // --no-ext-diff and --no-color guard against user git config changing the output.
  const { stdout } = await run(
    'git',
    ['diff', '--unified=0', '--no-ext-diff', '--no-color', ref, '--', filePath],
    { cwd },
  );

  // Hunk headers look like "@@ -12,3 +14,5 @@": 5 lines starting at line 14 in
  // the working file. The count is omitted when it's 1, and is 0 for a pure
  // deletion (nothing left on screen to mark).
  const lines = new Set<number>();
  for (const match of stdout.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    for (let i = 0; i < count; i++) {
      lines.add(start - 1 + i);
    }
  }
  return lines;
}
