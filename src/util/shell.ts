import type { HashAlgorithm } from '../ssh/types.js';

/** POSIX single-quote a string for remote shells. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** Quote a path for an OpenSSH sftp batch command (double-quote wrapping). */
export function sftpQuote(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** `mkdir -p` for several remote directories in one command. */
export function buildPosixMkdirScript(shellDirs: readonly string[]): string {
  return `mkdir -p -- ${shellDirs.map(shQuote).join(' ')}`;
}

const HASH_BINS: Record<HashAlgorithm, readonly [string, string]> = {
  sha256: ['sha256sum', 'shasum -a 256'],
  sha1: ['sha1sum', 'shasum -a 1'],
  sha512: ['sha512sum', 'shasum -a 512'],
  md5: ['md5sum', 'shasum -a md5'],
};

/**
 * Checksum many files in one round-trip. Each path emits an indexed
 * `__ARRE_HASH__<n>|<hex>|<bytes>` marker; missing files report NOT_FOUND and
 * an unreadable or unsupported one reports ERROR, so the mapping to the input
 * list never shifts. Falls back to Perl shasum where the *sum binary is absent.
 */
export function buildPosixHashScript(shellPaths: readonly string[], algorithm: HashAlgorithm): string {
  const [primary, fallback] = HASH_BINS[algorithm];
  return [
    `if command -v ${primary.split(' ')[0]} >/dev/null 2>&1; then __h_bin='${primary}'; else __h_bin='${fallback}'; fi`,
    '__h_n=0',
    `for __h_p in ${shellPaths.map(shQuote).join(' ')}; do`,
    `  if [ ! -f "$__h_p" ]; then printf '__ARRE_HASH__%s|NOT_FOUND\\n' "$__h_n"; __h_n=$((__h_n+1)); continue; fi`,
    `  __h_s=$(stat -L -c %s -- "$__h_p" 2>/dev/null || stat -L -f %z -- "$__h_p")`,
    `  __h_h=$($__h_bin -- "$__h_p" 2>/dev/null | cut -d' ' -f1)`,
    `  if [ -n "$__h_h" ]; then printf '__ARRE_HASH__%s|%s|%s\\n' "$__h_n" "$__h_h" "$__h_s"; else printf '__ARRE_HASH__%s|ERROR\\n' "$__h_n"; fi`,
    `  __h_n=$((__h_n+1))`,
    `done`,
  ].join('\n');
}

/**
 * One `stat` round-trip for many paths. Each path emits an indexed marker
 * line; missing paths are reported inline instead of failing the command.
 * Index-based markers keep the mapping stable even when paths contain '|'
 * or newlines (paths are never echoed back).
 */
export function buildPosixStatManyScript(shellPaths: readonly string[]): string {
  const quoted = shellPaths.map(shQuote).join(' ');
  return [
    '__ar_n=0',
    `for __ar_p in ${quoted}; do`,
    `  if [ ! -e "$__ar_p" ] && [ ! -L "$__ar_p" ]; then`,
    `    printf '__ARRE_STAT__%s|NOT_FOUND\\n' "$__ar_n"`,
    `  else`,
    `    __ar_r=0`,
    `    if [ -r "$__ar_p" ]; then __ar_r=1; fi`,
    `    __ar_l=`,
    `    if [ -L "$__ar_p" ]; then __ar_l=$(readlink "$__ar_p"); fi`,
    `    __ar_s=$(stat -L -c '%F|%s|%Y' -- "$__ar_p" 2>/dev/null || stat -L -f '%HT|%z|%m' -- "$__ar_p")`,
    `    printf '__ARRE_STAT__%s|%s|%s\\n' "$__ar_n" "$__ar_r" "$__ar_s"`,
    `    if [ -n "$__ar_l" ]; then printf '__ARRE_LINK__%s|%s\\n' "$__ar_n" "$__ar_l"; fi`,
    `  fi`,
    `  __ar_n=$((__ar_n+1))`,
    `done`,
  ].join('\n');
}
