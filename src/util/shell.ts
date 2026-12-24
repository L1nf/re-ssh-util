/** POSIX single-quote a string for remote shells. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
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
