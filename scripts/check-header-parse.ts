import { execFileSync } from 'child_process';
import { findChangesets, getChangesetDiff, mergeParents, readWorkspaceStatus } from '../src/plasticCli';
import { parseStatusHeader, parseWorkspaceInfoLine } from '../src/workspaceInfo';

function check(name: string, ok: boolean, detail: string): void {
  if (!ok) {
    console.error(`FAIL ${name}: ${detail}`);
    process.exitCode = 1;
    return;
  }
  console.log(`ok ${name}: ${detail}`);
}

const header = '/main/beta/optimization/extreme-struct-opt@MaidCafeSimulator/ProjectMaid@Accelix@unity (cs:13507 - head)\n';
const wi = 'Branch /main/beta/optimization/extreme-struct-opt@MaidCafeSimulator/ProjectMaid@Accelix@unity\n';
const legacy = 'cs:13507@rep:MaidCafeSimulator/ProjectMaid@repserver:Accelix@unity\n';
const oldBr = 'br:/main/beta cs:99 rep:Foo\n';

const h = parseStatusHeader(header);
const w = parseWorkspaceInfoLine(wi);
const l = parseStatusHeader(legacy);
const o = parseStatusHeader(oldBr);
const spaced = '/main/art review@Example@server';
check('branch with spaces', parseWorkspaceInfoLine('Branch ' + spaced).branch === '/main/art review'
  && parseStatusHeader(spaced + ' (cs:7)').branch === '/main/art review', spaced);

check('header branch', h.branch === '/main/beta/optimization/extreme-struct-opt', h.branch);
check('header cs', h.changeset === 13507, String(h.changeset));
check('header repo', h.repository === 'MaidCafeSimulator/ProjectMaid', h.repository);
check('wi branch', w.branch === '/main/beta/optimization/extreme-struct-opt', w.branch);
check('wi repo', w.repository === 'MaidCafeSimulator/ProjectMaid', w.repository);
check('legacy cs', l.changeset === 13507 && l.branch === '', `${l.branch}|${l.changeset}`);
check('old br:', o.branch === '/main/beta' && o.changeset === 99, `${o.branch}|${o.changeset}`);

const wk = process.argv[2];
if (!wk) process.exit(process.exitCode ?? 0);
const liveHeader = execFileSync('cm', ['status', '--header'], { cwd: wk, encoding: 'utf8' });
const liveWi = execFileSync('cm', ['wi'], { cwd: wk, encoding: 'utf8' });
const liveH = parseStatusHeader(liveHeader);
const liveW = parseWorkspaceInfoLine(liveWi);
console.log(`live header raw: ${liveHeader.trim()}`);
console.log(`live wi raw: ${liveWi.trim()}`);
check('live header branch', liveH.branch.startsWith('/'), `${liveH.branch} cs=${liveH.changeset}`);
check('live wi branch', liveW.branch === liveH.branch, `${liveW.branch}`);
check('live not unknown', liveH.branch !== 'unknown' && liveH.branch.length > 0, liveH.branch);

async function checkLiveHistory(cwd: string) {
  const status = await readWorkspaceStatus(cwd);
  check('workspace status', status.baseCs === liveH.changeset && status.branch === liveH.branch, status.branch);
  const [workspace] = await findChangesets(cwd, { id: status.baseCs, limit: 1 });
  const history = await findChangesets(cwd, { branches: [status.branch], limit: 5 });
  check('branch filter', history.every(item => item.branch === status.branch), status.branch);
  if (workspace.branch === status.branch) {
    check('branch history', history.length > 0, String(history.length));
    if (liveHeader.includes(' - head)')) {
      check('branch head', history[0]?.id === status.baseCs, String(history[0]?.id));
    }
  }
  const first = await findChangesets(cwd, { limit: 50 });
  const before = first.at(-1)!.id;
  const second = await findChangesets(cwd, { before, limit: 5 });
  check('history pagination', second.every(item => item.id < before), String(before));
  const merges = await mergeParents(cwd, first);
  const pair = first.find(item => item.parentId);
  if (pair) {
    const result = getChangesetDiff(cwd, pair.parentId, pair.id);
    check('share in-flight diff', result === getChangesetDiff(cwd, pair.parentId, pair.id), String(pair.id));
    const files = await result;
    check('reuse completed diff', files === await getChangesetDiff(cwd, pair.parentId, pair.id), String(files.length));
  }
  for (const [target, sources] of merges) {
    check('merge parents', first.some(item => item.id === target) && sources.every(id => id < target), sources + ' → ' + target);
  }
}

checkLiveHistory(wk).catch(error => {
  console.error(error);
  process.exitCode = 1;
});

