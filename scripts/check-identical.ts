import { isIdentical } from '../src/identicalFilter';

const utf8 = (text: string) => Buffer.from(text, 'utf8');
const utf16 = (text: string) => Buffer.from('\uFEFF' + text, 'utf16le');
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]);

const cases: [name: string, file: string, a: Buffer, b: Buffer, identical: boolean][] = [
  ['line endings, trailing space and UTF-8 BOM', 'a.cs', utf8('\uFEFFone \r\ntwo\r\n'), utf8('one\ntwo'), true],
  ['line endings in UTF-16', 'a.txt', utf16('하나\r\n둘'), utf16('하나\n둘'), true],
  ['changed text', 'a.cs', utf8('one'), utf8('two'), false],
  ['UTF-16 converted to UTF-8', 'a.cs', utf16('하나'), utf8('하나'), false],
  ['changed text that is not UTF-8', 'a.cs', Buffer.from([0xb0, 0xa1]), Buffer.from([0xb3, 0xaa]), false],
  ['same image', 'a.png', png, Buffer.from(png), true],
  ['changed image', 'a.png', png, Buffer.concat([png, png]), false],
];

for (const [name, file, a, b, identical] of cases) {
  const ok = isIdentical(file, a, b) === identical;
  console.log((ok ? 'ok ' : 'FAIL ') + name);
  if (!ok) process.exitCode = 1;
}
