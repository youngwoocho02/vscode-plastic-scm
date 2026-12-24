import * as fs from 'fs/promises';
import * as path from 'path';
import { ChangeStatus, PlasticChange } from './types';
import { getFileContentBuffer, logDiag } from './plasticCli';

/** Binary or YAML assets: only byte-identical counts as cleanup. */
const BYTE_ONLY_EXTENSIONS = new Set([
  '.prefab',
  '.asset',
  '.unity',
  '.mat',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.tga',
  '.bmp',
  '.wav',
  '.mp3',
  '.ogg',
  '.fbx',
  '.mesh',
  '.anim',
  '.controller',
  '.playable',
]);

/** Always text-compare even if the buffer contains NULs (UTF-16 .cs, etc.). */
const TEXT_FORCE_EXTENSIONS = new Set([
  '.cs',
  '.md',
  '.asmdef',
  '.json',
  '.txt',
  '.yaml',
  '.yml',
  '.xml',
  '.shader',
  '.cginc',
  '.hlsl',
  '.uxml',
  '.uss',
  '.editorconfig',
  '.py',
  '.cmd',
  '.conf',
  '.meta',
  '.js',
  '.ts',
  '.tsx',
  '.jsx',
  '.css',
  '.html',
  '.htm',
  '.csv',
  '.gitignore',
  '.npmrc',
]);

const COMPARE_CONCURRENCY = 4;

function extOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const base = path.posix.basename(normalized);
  if (base === '.editorconfig' || base === '.gitignore' || base === '.npmrc') {
    return base;
  }
  return path.posix.extname(normalized).toLowerCase();
}

/** Decodes UTF-16 with a BOM, otherwise UTF-8. Undefined when the bytes are not valid in that encoding. */
function decodeText(data: Buffer): { encoding: string; text: string } | undefined {
  const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le'
    : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be'
    : 'utf-8';
  try {
    return { encoding, text: new TextDecoder(encoding, { fatal: true }).decode(data) };
  } catch {
    return undefined;
  }
}

/**
 * Treat BOM, mixed/CRLF/LF, trailing spaces, and extra final newlines as identical.
 * Matches phantom CH from Unity checkout / editor line-ending rewrites.
 */
export function normalizeText(text: string): string {
  let s = text.replace(/^\uFEFF/, '');
  s = s.replace(/\r\r\n/g, '\n').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  s = s.replace(/[^\S\n]+$/gm, '');
  s = s.replace(/\n+$/, '');
  return s;
}

function looksBinary(filePath: string, data: Buffer): boolean {
  const ext = extOf(filePath);
  if (TEXT_FORCE_EXTENSIONS.has(ext)) {
    return false;
  }
  if (BYTE_ONLY_EXTENSIONS.has(ext)) {
    return true;
  }
  if (data.length >= 2 && ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff))) {
    return false;
  }
  const sample = data.subarray(0, Math.min(data.length, 8192));
  return sample.includes(0);
}

function toAbs(workspaceRoot: string, filePath: string): string {
  return path.isAbsolute(filePath) ? filePath : path.join(workspaceRoot, filePath);
}

export type IdenticalCompareResult = 'identical' | 'different' | 'skip';

/** Compare workspace Changed file to head. Bytes first; then text ignoring EOL/BOM/trailing space. */
export async function compareChangedToHead(
  change: PlasticChange,
  workspaceRoot: string,
  baseCs: number,
): Promise<IdenticalCompareResult> {
  if (change.status !== ChangeStatus.Changed) {
    return 'skip';
  }
  if (baseCs <= 0) {
    return 'skip';
  }

  const absPath = toAbs(workspaceRoot, change.path);
  let workspaceBuf: Buffer;
  try {
    workspaceBuf = await fs.readFile(absPath);
  } catch {
    return 'skip';
  }

  const headPath = change.oldPath ? toAbs(workspaceRoot, change.oldPath) : change.path;
  let headBuf: Buffer;
  try {
    headBuf = await getFileContentBuffer(workspaceRoot, headPath, `cs:${baseCs}`);
  } catch {
    return 'skip';
  }

  return isIdentical(change.path, workspaceBuf, headBuf) ? 'identical' : 'different';
}

/** Cleanup undoes files this accepts, so bytes that cannot be read as the same encoding count as different. */
export function isIdentical(filePath: string, a: Buffer, b: Buffer): boolean {
  if (a.equals(b)) return true;
  if (looksBinary(filePath, a) || looksBinary(filePath, b)) return false;
  const left = decodeText(a);
  const right = decodeText(b);
  return !!left && !!right && left.encoding === right.encoding && normalizeText(left.text) === normalizeText(right.text);
}

async function mapConcurrent<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }

  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex++;
      if (index >= items.length) {
        return;
      }
      results[index] = await fn(items[index]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/** Find Changed files whose workspace content matches head. View filters are ignored. */
export async function findIdenticalChanges(
  changes: PlasticChange[],
  workspaceRoot: string,
  baseCs: number,
): Promise<{ identical: PlasticChange[]; scannedCount: number; differentCount: number; skipCount: number }> {
  const candidates = changes.filter(c => c.status === ChangeStatus.Changed);
  if (candidates.length === 0) {
    return { identical: [], scannedCount: 0, differentCount: 0, skipCount: 0 };
  }

  const t0 = Date.now();
  const outcomes = await mapConcurrent(candidates, COMPARE_CONCURRENCY, async change => ({
    change,
    result: await compareChangedToHead(change, workspaceRoot, baseCs),
  }));

  const identical = outcomes.filter(o => o.result === 'identical').map(o => o.change);
  const differentCount = outcomes.filter(o => o.result === 'different').length;
  const skipCount = outcomes.filter(o => o.result === 'skip').length;
  const skipSample = outcomes.filter(o => o.result === 'skip').slice(0, 3).map(o => o.change.path);
  logDiag(
    `[identical] scanned=${candidates.length} identical=${identical.length} ` +
    `different=${differentCount} skip=${skipCount}` +
    (skipSample.length > 0 ? ` skipSample=${skipSample.join(' | ')}` : '') +
    ` in ${Date.now() - t0}ms`,
  );
  return { identical, scannedCount: candidates.length, differentCount, skipCount };
}
