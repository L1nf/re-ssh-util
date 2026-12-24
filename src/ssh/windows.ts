/**
 * Windows remote commands. All commands run through
 * `powershell -NoProfile -EncodedCommand <base64-utf16le>`, which sidesteps
 * quoting hazards of ssh → cmd.exe → PowerShell layering. Scripts emit
 * ARRE_-prefixed markers that the client parses; PowerShell errors exit
 * nonzero and surface as REMOTE_ERROR.
 */

function encodePs(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function psCommand(script: string): string {
  return `powershell -NoProfile -EncodedCommand ${encodePs(script)}`;
}

/** psLiteral('C:/x y') -> 'C:/x y' with single-quote PS escaping. */
export function psLiteral(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

const STAT_FIELDS = `$t='file'
if ($i.PSIsContainer) { $t='directory' } elseif ($i.LinkType) { $t='symlink' }
$ro = if ($i.Attributes -band [IO.FileAttributes]::ReadOnly) {0} else {1}
$mt = [DateTimeOffset]::new($i.LastWriteTimeUtc).ToUnixTimeSeconds()
$tgt = ''
if ($i.LinkType) { $tgt = @($i.Target)[0] }`;

export function buildStatScript(shellPath: string): string {
  return [
    `$p = ${psLiteral(shellPath)}`,
    `if (-not (Test-Path -LiteralPath $p)) { 'ARRE_NOTFOUND'; exit 0 }`,
    `$i = Get-Item -LiteralPath $p -Force`,
    STAT_FIELDS,
    `"ARRE_STAT|$t|$($i.Length)|$mt|$ro|$tgt"`,
  ].join('\n');
}

/** One PowerShell round-trip for many paths; markers carry the input index. */
export function buildStatManyScript(shellPaths: readonly string[]): string {
  return [
    `$paths = @(${shellPaths.map(psLiteral).join(', ')})`,
    `$n = 0`,
    `foreach ($p in $paths) {`,
    `  if (-not (Test-Path -LiteralPath $p)) { "ARRE_NOTFOUND|$n"; $n++; continue }`,
    `  $i = Get-Item -LiteralPath $p -Force`,
    STAT_FIELDS,
    `  "ARRE_STAT|$n|$t|$($i.Length)|$mt|$ro|$tgt"`,
    `  $n++`,
    `}`,
  ].join('\n');
}

export function buildListScript(shellPath: string): string {
  return [
    `$d = ${psLiteral(shellPath)}`,
    `if (-not (Test-Path -LiteralPath $d -PathType Container)) { 'ARRE_NOTFOUND'; exit 0 }`,
    `Get-ChildItem -LiteralPath $d -Force | ForEach-Object {`,
    `  $i = $_`,
    STAT_FIELDS,
    `  "ARRE_ENTRY|$t|$($i.Length)|$mt|$ro|$tgt|$($i.Name)"`,
    `}`,
  ].join('\n');
}

export function buildFindScript(shellPath: string, maxDepth: number, pattern?: string): string {
  const filter = pattern ? ` -Filter ${psLiteral(pattern)}` : '';
  return [
    `$d = ${psLiteral(shellPath)}`,
    `if (-not (Test-Path -LiteralPath $d -PathType Container)) { 'ARRE_NOTFOUND'; exit 0 }`,
    `Get-ChildItem -LiteralPath $d -Recurse -Depth ${maxDepth} -File${filter} -ErrorAction SilentlyContinue |`,
    `  Select-Object -First 1001 -ExpandProperty FullName`,
  ].join('\n');
}

export function buildGrepScript(shellPath: string, pattern: string, maxDepth: number, literal: boolean): string {
  // -SimpleMatch for literal mode; default is regex. Binary content is read
  // as text by Select-String, which is the RE use case (grep -a equivalent).
  const matcher = literal
    ? `Select-String -List -SimpleMatch -Pattern ${psLiteral(pattern)}`
    : `Select-String -List -Pattern ${psLiteral(pattern)}`;
  return [
    `$d = ${psLiteral(shellPath)}`,
    `if (-not (Test-Path -LiteralPath $d -PathType Container)) { 'ARRE_NOTFOUND'; exit 0 }`,
    `Get-ChildItem -LiteralPath $d -Recurse -Depth ${maxDepth} -File -ErrorAction SilentlyContinue |`,
    `  ${matcher} -ErrorAction SilentlyContinue |`,
    `  Select-Object -First 201 -ExpandProperty Path`,
  ].join('\n');
}
