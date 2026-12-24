import type { BinaryDynamicInfo } from '../binary/binary.js';

const STANDARD_DIRS: Record<string, readonly string[]> = {
  'x86-64': [
    '/lib', '/lib64', '/usr/lib', '/usr/lib64',
    '/usr/lib/x86_64-linux-gnu', '/lib/x86_64-linux-gnu',
    '/usr/local/lib',
  ],
  aarch64: [
    '/lib', '/lib64', '/usr/lib', '/usr/lib64',
    '/usr/lib/aarch64-linux-gnu', '/lib/aarch64-linux-gnu',
    '/usr/local/lib',
  ],
  x86: ['/lib', '/usr/lib', '/lib/i386-linux-gnu', '/usr/lib/i386-linux-gnu', '/usr/local/lib'],
  arm: ['/lib', '/usr/lib', '/lib/arm-linux-gnueabihf', '/usr/lib/arm-linux-gnueabihf', '/usr/local/lib'],
};

const FALLBACK_DIRS: readonly string[] = ['/lib', '/lib64', '/usr/lib', '/usr/lib64', '/usr/local/lib'];

/** Windows loader directories; a 32-bit process on 64-bit Windows loads from SysWOW64. */
const PE_DIRS: Record<32 | 64, readonly string[]> = {
  64: ['C:/Windows/System32', 'C:/Windows', 'C:/Windows/SysWOW64'],
  32: ['C:/Windows/SysWOW64', 'C:/Windows/System32', 'C:/Windows'],
};

/** macOS loader directories for bare install names. */
const MACHO_DIRS: readonly string[] = ['/usr/lib', '/usr/local/lib', '/opt/homebrew/lib'];

/** Expand @loader_path / @executable_path in an LC_RPATH entry; null when unknown. */
export function expandLoaderPath(entry: string, originDir: string | null): string | null {
  if (!/^@(?:loader_path|executable_path)\/?/.test(entry)) return entry;
  if (!originDir) return null;
  return entry.replace(/^@(?:loader_path|executable_path)\/?/, `${originDir}/`);
}

/** Ordered dependency search dirs: rpath/$ORIGIN, origin dir, extras, format loader dirs. */
export function depSearchDirs(
  info: BinaryDynamicInfo,
  originDir: string | null,
  extraDirs?: string[],
): string[] {
  const dirs: string[] = [];
  const addDir = (d?: string | null) => {
    if (d && d.length > 0 && !dirs.includes(d)) dirs.push(d);
  };
  if (info.format === 'elf') {
    for (const r of info.rpaths) addDir(r.replace(/\$\{?ORIGIN\}?/g, originDir ?? ''));
  } else if (info.format === 'macho') {
    for (const r of info.rpaths) {
      const expanded = expandLoaderPath(r, originDir);
      if (expanded) addDir(expanded);
    }
  }
  addDir(originDir);
  for (const d of extraDirs ?? []) addDir(d);
  if (info.format === 'pe') {
    for (const d of PE_DIRS[info.bits] ?? PE_DIRS[64]) addDir(d);
  } else if (info.format === 'macho') {
    for (const d of MACHO_DIRS) addDir(d);
  } else {
    for (const d of STANDARD_DIRS[info.arch] ?? FALLBACK_DIRS) addDir(d);
  }
  return dirs;
}

/**
 * Ordered remote candidates for one dependency name. Mach-O install names
 * may be absolute or @rpath/@loader_path/@executable_path relative; ELF
 * sonames and PE DLL names are searched in the ordered directories.
 */
export function depCandidates(
  name: string,
  info: BinaryDynamicInfo,
  dirs: string[],
  originDir: string | null,
): string[] {
  if (name.startsWith('/')) return [name];
  let candidates: string[];
  if (name.startsWith('@rpath/')) {
    const rest = name.slice('@rpath/'.length);
    const bases = info.rpaths
      .map((r) => expandLoaderPath(r, originDir))
      .filter((d): d is string => Boolean(d));
    candidates = (bases.length > 0 ? bases : dirs).map((d) => `${d}/${rest}`);
  } else if (name.startsWith('@loader_path/') || name.startsWith('@executable_path/')) {
    const rest = name.slice(name.indexOf('/') + 1);
    candidates = originDir ? [`${originDir}/${rest}`] : [];
  } else {
    candidates = dirs.map((d) => `${d}/${name}`);
  }
  return [...new Set(candidates)];
}

/** Count entries by status (fetched / cache_hit / not_found / error / skipped). */
export function countByStatus(entries: readonly { status: string }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const e of entries) counts[e.status] = (counts[e.status] ?? 0) + 1;
  return counts;
}
