import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { pread, readCString as cString } from './binary-read.js';
import { SshError } from '../util/errors.js';

export interface MachoDynamicInfo {
  /** LC_LOAD_DYLIB / LC_LOAD_WEAK_DYLIB / LC_REEXPORT_DYLIB install names, in file order. */
  needed: string[];
  /** LC_RPATH entries, kept verbatim. */
  rpaths: string[];
  /** x86-64, aarch64, x86, arm, or 'other'. */
  arch: string;
  bits: 32 | 64;
}

export interface MachoSymbol {
  name: string;
  /** Defined-symbol virtual address as 0x-hex; empty for pure imports. */
  address: string;
  size: number;
  kind: 'func' | 'object' | 'other';
}

export interface MachoSymbolInfo {
  imports: MachoSymbol[];
  exports: MachoSymbol[];
}

const MH_MAGIC = 0xfeedface;
const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;

const LC_SYMTAB = 0x2;
const LC_LOAD_DYLIB = 0xc;
const LC_LOAD_WEAK_DYLIB = 0x80000018;
const LC_RPATH = 0x8000001c;
const LC_REEXPORT_DYLIB = 0x8000001f;

const N_EXT = 0x01;
const N_TYPE = 0x0e;
const N_UNDF = 0x00;
const N_INDR = 0x0a;

const CPU_TYPES: Record<number, string> = {
  0x00000007: 'x86',
  0x0000000c: 'arm',
  0x01000007: 'x86-64',
  0x0100000c: 'aarch64',
};

// Caps for header-supplied sizes: the parser reads untrusted binaries, so a
// crafted Mach-O must not be able to make the server allocate gigabytes.
const MAX_COMMANDS = 4096;
const MAX_COMMAND_BYTES = 4 * 1024 * 1024;
const MAX_SYMBOLS = 1_000_000;
const MAX_STRTAB_BYTES = 64 * 1024 * 1024;

interface LoadCommand {
  cmd: number;
  cmdsize: number;
  offset: number;
}

interface MachoHeaders {
  bits: 32 | 64;
  le: boolean;
  arch: string;
  commands: Buffer;
  ncmds: number;
  sliceOffset: number;
}

/** Fat binaries: return the file offset of the first architecture slice. */
async function locateSlice(fh: fsPromises.FileHandle, filePath: string): Promise<number> {
  const head = await pread(fh, 8, 0);
  if (head.length < 8) {
    throw new SshError('INVALID_INPUT', `Not a Mach-O file: ${filePath}`);
  }
  const magic = head.readUInt32BE(0);
  if (magic !== FAT_MAGIC && magic !== FAT_MAGIC_64) return 0;
  const count = head.readUInt32BE(4);
  if (count === 0 || count > 64) {
    throw new SshError('INVALID_INPUT', `Fat Mach-O has an unusable architecture count in ${filePath}: ${count}`);
  }
  const archSize = magic === FAT_MAGIC_64 ? 32 : 20;
  const arch = await pread(fh, archSize, 8);
  if (arch.length < archSize) {
    throw new SshError('INVALID_INPUT', `Truncated fat Mach-O header in ${filePath}`);
  }
  const offset = magic === FAT_MAGIC_64 ? Number(arch.readBigUInt64BE(8)) : arch.readUInt32BE(8);
  if (!Number.isSafeInteger(offset) || offset < 0x40 || offset > 0x7fffffff) {
    throw new SshError('INVALID_INPUT', `Fat Mach-O slice offset out of range in ${filePath}`);
  }
  return offset;
}

async function readHeaders(fh: fsPromises.FileHandle, filePath: string): Promise<MachoHeaders> {
  const sliceOffset = await locateSlice(fh, filePath);
  const head = await pread(fh, 32, sliceOffset);
  if (head.length < 28) {
    throw new SshError('INVALID_INPUT', `Not a Mach-O file: ${filePath}`);
  }
  const magicLE = head.readUInt32LE(0);
  const magicBE = head.readUInt32BE(0);
  let bits: 32 | 64;
  let le: boolean;
  if (magicLE === MH_MAGIC_64) {
    bits = 64;
    le = true;
  } else if (magicBE === MH_MAGIC_64) {
    bits = 64;
    le = false;
  } else if (magicLE === MH_MAGIC) {
    bits = 32;
    le = true;
  } else if (magicBE === MH_MAGIC) {
    bits = 32;
    le = false;
  } else {
    throw new SshError('INVALID_INPUT', `Not a Mach-O file: ${filePath}`);
  }
  const u32 = (buf: Buffer, offset: number): number => (le ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset));
  const cputype = u32(head, 4);
  const ncmds = u32(head, 16);
  const sizeofcmds = u32(head, 20);
  if (ncmds === 0 || ncmds > MAX_COMMANDS) {
    throw new SshError('INVALID_INPUT', `Mach-O has an unusable load-command count in ${filePath}: ${ncmds}`);
  }
  if (sizeofcmds < ncmds * 8 || sizeofcmds > MAX_COMMAND_BYTES) {
    throw new SshError('INVALID_INPUT', `Mach-O load commands out of range in ${filePath}: ${sizeofcmds} bytes`);
  }
  const commands = await pread(fh, sizeofcmds, sliceOffset + (bits === 64 ? 32 : 28));
  if (commands.length < sizeofcmds) {
    throw new SshError('INVALID_INPUT', `Truncated Mach-O load commands in ${filePath}`);
  }
  return { bits, le, arch: CPU_TYPES[cputype] ?? 'other', commands, ncmds, sliceOffset };
}

function loadCommands(h: MachoHeaders): LoadCommand[] {
  const u32 = (offset: number): number => (h.le ? h.commands.readUInt32LE(offset) : h.commands.readUInt32BE(offset));
  const commands: LoadCommand[] = [];
  let at = 0;
  for (let i = 0; i < h.ncmds; i++) {
    if (at + 8 > h.commands.length) break;
    const cmd = u32(at);
    const cmdsize = u32(at + 4);
    if (cmdsize < 8 || at + cmdsize > h.commands.length) break;
    commands.push({ cmd, cmdsize, offset: at });
    at += cmdsize;
  }
  return commands;
}

/** Read the inline path of a dylib/rpath command (offset relative to the command). */
function commandString(h: MachoHeaders, command: LoadCommand, offsetField: number): string | null {
  if (offsetField + 4 > command.cmdsize) return null;
  const relative = h.le
    ? h.commands.readUInt32LE(command.offset + offsetField)
    : h.commands.readUInt32BE(command.offset + offsetField);
  if (relative < offsetField + 4 || relative >= command.cmdsize) return null;
  return cString(h.commands, command.offset + relative, command.offset + command.cmdsize);
}

/**
 * Parse the dylib load commands of a local Mach-O file. Install names are
 * reported verbatim (absolute, @rpath/, @loader_path/ or bare); expansion
 * happens in the client, which knows the binary's remote directory.
 */
export async function parseMachoDynamic(filePath: string): Promise<MachoDynamicInfo> {
  const fh = await fsPromises.open(filePath, fs.constants.O_RDONLY);
  try {
    const headers = await readHeaders(fh, filePath);
    const needed: string[] = [];
    const rpaths: string[] = [];
    for (const command of loadCommands(headers)) {
      if (command.cmd === LC_RPATH) {
        const path = commandString(headers, command, 8);
        if (path) rpaths.push(path);
      } else if (
        command.cmd === LC_LOAD_DYLIB ||
        command.cmd === LC_LOAD_WEAK_DYLIB ||
        command.cmd === LC_REEXPORT_DYLIB
      ) {
        const name = commandString(headers, command, 8);
        if (name) needed.push(name);
      }
    }
    return { needed, rpaths, arch: headers.arch, bits: headers.bits };
  } finally {
    await fh.close();
  }
}

/**
 * Parse the LC_SYMTAB of a local Mach-O file: external undefined entries are
 * imports, external defined entries with a nonzero value are exports. The
 * dyld export trie is out of scope, so stripped binaries may report fewer
 * exports. Fat binaries use their first slice.
 */
export async function parseMachoSymbols(filePath: string): Promise<MachoSymbolInfo> {
  const fh = await fsPromises.open(filePath, fs.constants.O_RDONLY);
  try {
    const headers = await readHeaders(fh, filePath);
    const symtab = loadCommands(headers).find((command) => command.cmd === LC_SYMTAB);
    if (!symtab || symtab.cmdsize < 24) return { imports: [], exports: [] };

    const u32 = (buf: Buffer, offset: number): number => (headers.le ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset));
    const symoff = u32(headers.commands, symtab.offset + 8);
    const nsyms = u32(headers.commands, symtab.offset + 12);
    const stroff = u32(headers.commands, symtab.offset + 16);
    const strsize = u32(headers.commands, symtab.offset + 20);
    if (nsyms === 0 || nsyms > MAX_SYMBOLS) return { imports: [], exports: [] };
    if (strsize > MAX_STRTAB_BYTES) {
      throw new SshError('INVALID_INPUT', `Mach-O string table too large in ${filePath}: ${strsize} bytes`);
    }

    const entrySize = headers.bits === 64 ? 16 : 12;
    const table = await pread(fh, nsyms * entrySize, headers.sliceOffset + symoff);
    if (table.length < nsyms * entrySize) {
      throw new SshError('INVALID_INPUT', `Truncated Mach-O symbol table in ${filePath}`);
    }
    const strings = await pread(fh, strsize, headers.sliceOffset + stroff);
    if (strings.length < strsize) {
      throw new SshError('INVALID_INPUT', `Truncated Mach-O string table in ${filePath}`);
    }

    const imports: MachoSymbol[] = [];
    const exports: MachoSymbol[] = [];
    for (let i = 0; i < nsyms; i++) {
      const at = i * entrySize;
      const strx = u32(table, at);
      const type = table[at + 4];
      const value =
        headers.bits === 64
          ? headers.le
            ? table.readBigUInt64LE(at + 8)
            : table.readBigUInt64BE(at + 8)
          : BigInt(u32(table, at + 8));
      const name = cString(strings, strx, strings.length);
      if (!name || (type & N_EXT) === 0) continue;
      const kind = type & N_TYPE;
      if (kind === N_UNDF) {
        imports.push({ name, address: '', size: 0, kind: 'func' });
      } else if (kind !== N_INDR && value !== 0n) {
        exports.push({ name, address: `0x${value.toString(16)}`, size: 0, kind: 'func' });
      }
    }
    return { imports, exports };
  } finally {
    await fh.close();
  }
}
