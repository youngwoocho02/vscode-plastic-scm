import { execFileSync } from 'child_process';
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

const xml = execFileSync('cm', [
  'find', 'changeset', `where changesetid = ${liveH.changeset}`,
  'order', 'by', 'date', 'desc', 'limit', '5',
  '--xml', '--nototal',
], { cwd: wk, encoding: 'utf8' });
const count = (xml.match(/<CHANGESETID>/gi) ?? []).length;
check('live find count', count > 0, `${count} changesets`);
const firstId = xml.match(/<CHANGESETID>(\d+)<\/CHANGESETID>/i)?.[1];
check('live workspace cs', firstId === String(liveH.changeset), `xml=${firstId} header=${liveH.changeset}`);

