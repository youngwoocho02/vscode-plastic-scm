export function parseStatusHeader(headerRaw: string): {
  branch: string;
  changeset: number;
  repository: string;
} {
  const text = headerRaw.replace(/^\uFEFF/, '').trim();
  const csMatch = text.match(/\bcs:(\d+)/i);
  const changeset = csMatch ? parseInt(csMatch[1], 10) : 0;

  let branch = '';
  const brMatch = text.match(/\bbr:(\/[^\s@)]+|[^\s@)]+)/i);
  if (brMatch) {
    branch = brMatch[1];
  } else {
    const specMatch = text.match(/^(\/[^@\r\n]+)@/m);
    if (specMatch) branch = specMatch[1];
  }

  let repository = '';
  const repMatch = text.match(/\brep:([^@\s)]+)/i);
  if (repMatch) {
    repository = repMatch[1];
  } else {
    const atMatch = text.match(/^\/[^@\r\n]+@([^@\r\n]+)/m);
    if (atMatch) repository = atMatch[1];
  }

  return { branch, changeset, repository };
}

export function parseWorkspaceInfoLine(wiRaw: string): { branch: string; repository: string } {
  const line = wiRaw.split(/\r?\n/).map(l => l.trim()).find(l => l.length > 0) ?? '';
  const m = line.match(/^Branch\s+(.+)/i);
  const spec = m?.[1] ?? '';
  if (!spec) return { branch: '', repository: '' };
  const at = spec.indexOf('@');
  if (at < 0) return { branch: spec, repository: '' };
  return {
    branch: spec.slice(0, at),
    repository: spec.slice(at + 1).split('@')[0] ?? '',
  };
}
