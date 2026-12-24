import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { pread, readU16 as u16, readU32 as u32, readU64 as u64 } from './binary-read.js';
import { SshError } from '../util/errors.js';

export interface ElfDynamicInfo {
  /** DT_NEEDED shared object names, in file order. */
  needed: string[];
  /** DT_RPATH / DT_RUNPATH entries, split on ':'/';' and kept verbatim otherwise. */
  rpaths: string[];
  /** Rough architecture tag: x86-64, aarch64, x86, arm, riscv64, loongarch64, or 'other'. */
  arch: string;
  bits: 32 | 64;
}

export interface ElfSymbol {
  name: string;
  /** Defined-symbol virtual address as 0x-hex; empty for pure imports. */
  address: string;
  size: number;
  kind: 'func' | 'object' | 'other';
  /** Version from a `name@@version` / `name@version` export, when present. */
  version?: string;
  /** True for the default version (`name@@version`). */
  version_default?: boolean;
}

export interface ElfSymbolInfo {
  imports: ElfSymbol[];
  exports: ElfSymbol[];
}

const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const DT_NULL = 0;
const DT_NEEDED = 1;
const DT_STRTAB = 5;
const DT_STRSZ = 10;
const DT_RPATH = 15;
const DT_RUNPATH = 29;

const MACHINES: Record<number, string> = {
  0x03: 'x86',
  0x28: 'arm',
  0x3e: 'x86-64',
  0xb7: 'aarch64',
  0xf3: 'riscv64',
  0x102: 'loongarch64',
};

// Caps for header-supplied sizes: this parser reads untrusted binaries, and a
// crafted ELF must not be able to make the server allocate gigabytes.
const MAX_DYNAMIC_BYTES = 16 * 1024 * 1024;
const MAX_STRTAB_BYTES = 64 * 1024 * 1024;
const MAX_PHDR_BYTES = 16 * 1024 * 1024;
const MAX_SHDR_BYTES = 16 * 1024 * 1024;
const MAX_SYMTAB_BYTES = 64 * 1024 * 1024;

/**
 * Parse the dynamic section of a local ELF file (DT_NEEDED, DT_RPATH,
 * DT_RUNPATH) using positioned reads so multi-hundred-MB vmlinux images are
 * not loaded into memory.
 */
export async function parseElfDynamic(filePath: string): Promise<ElfDynamicInfo> {
  const fh = await fsPromises.open(filePath, fs.constants.O_RDONLY);
  try {
    const ident = await pread(fh, 16, 0);
    if (ident.length < 16 || ident[0] !== 0x7f || ident[1] !== 0x45 || ident[2] !== 0x4c || ident[3] !== 0x46) {
      throw new SshError('INVALID_INPUT', `Not an ELF file: ${filePath}`);
    }
    const bits = ident[4] === 2 ? (64 as const) : ident[4] === 1 ? (32 as const) : null;
    const le = ident[5] === 1;
    if (!bits || (ident[5] !== 1 && ident[5] !== 2)) {
      throw new SshError('INVALID_INPUT', `Unsupported ELF class/endianness in ${filePath}`);
    }

    const ehdr = await pread(fh, 64, 0);
    if (ehdr.length < 64) {
      throw new SshError('INVALID_INPUT', `Truncated ELF header in ${filePath}`);
    }
    const machine = u16(ehdr, 18, le);
    const phoff = bits === 64 ? u64(ehdr, 32, le) : BigInt(u32(ehdr, 28, le));
    const phentsize = bits === 64 ? u16(ehdr, 54, le) : u16(ehdr, 42, le);
    const phnum = bits === 64 ? u16(ehdr, 56, le) : u16(ehdr, 44, le);
    if (
      phnum === 0 ||
      phnum > 128 ||
      phentsize < (bits === 64 ? 56 : 32) ||
      phentsize * phnum > MAX_PHDR_BYTES
    ) {
      throw new SshError('INVALID_INPUT', `ELF has no usable program headers: ${filePath}`);
    }

    const phbuf = await pread(fh, phentsize * phnum, Number(phoff));
    if (phbuf.length < phentsize * phnum) {
      throw new SshError('INVALID_INPUT', `Truncated ELF program headers in ${filePath}`);
    }
    let dynOffset: bigint | null = null;
    let dynFilesz = 0n;
    const loads: Array<{ vaddr: bigint; filesz: bigint; offset: bigint }> = [];
    for (let i = 0; i < phnum; i++) {
      const ph = phbuf.subarray(i * phentsize, (i + 1) * phentsize);
      const pType = u32(ph, 0, le);
      if (pType === PT_LOAD) {
        const pOffset = bits === 64 ? u64(ph, 8, le) : BigInt(u32(ph, 4, le));
        const pVaddr = bits === 64 ? u64(ph, 16, le) : BigInt(u32(ph, 8, le));
        const pFilesz = bits === 64 ? u64(ph, 32, le) : BigInt(u32(ph, 16, le));
        loads.push({ vaddr: pVaddr, filesz: pFilesz, offset: pOffset });
      } else if (pType === PT_DYNAMIC) {
        dynOffset = bits === 64 ? u64(ph, 8, le) : BigInt(u32(ph, 4, le));
        dynFilesz = bits === 64 ? u64(ph, 32, le) : BigInt(u32(ph, 16, le));
      }
    }
    if (dynOffset === null) {
      // Statically linked or stripped of PT_DYNAMIC: no dependencies to report.
      return { needed: [], rpaths: [], arch: MACHINES[machine] ?? 'other', bits };
    }

    const vaddrToFile = (vaddr: bigint): bigint | null => {
      for (const l of loads) {
        if (vaddr >= l.vaddr && vaddr < l.vaddr + l.filesz) {
          return l.offset + (vaddr - l.vaddr);
        }
      }
      return null;
    };

    // Pass 1: locate the string table (needs both DT_STRTAB and DT_STRSZ).
    const dynSize = Number(dynFilesz);
    if (dynSize > MAX_DYNAMIC_BYTES) {
      throw new SshError('INVALID_INPUT', `Dynamic section too large in ${filePath}: ${dynSize} bytes`);
    }
    const dyn = await pread(fh, dynSize, Number(dynOffset));
    const entsize = bits === 64 ? 16 : 8;
    const dynEntries: Array<{ tag: bigint; val: bigint }> = [];
    for (let off = 0; off + entsize <= dyn.length; off += entsize) {
      const tag = bits === 64 ? u64(dyn, off, le) : BigInt(u32(dyn, off, le));
      if (tag === BigInt(DT_NULL)) break;
      const val = bits === 64 ? u64(dyn, off + 8, le) : BigInt(u32(dyn, off + 4, le));
      dynEntries.push({ tag, val });
    }

    const strtabVaddr = dynEntries.find((e) => e.tag === BigInt(DT_STRTAB))?.val ?? null;
    const strsz = dynEntries.find((e) => e.tag === BigInt(DT_STRSZ))?.val ?? 0n;
    let strtabBuf: Buffer | null = null;
    if (strtabVaddr !== null && strsz > 0n) {
      if (strsz > BigInt(MAX_STRTAB_BYTES)) {
        throw new SshError('INVALID_INPUT', `DT_STRTAB too large in ${filePath}: ${strsz} bytes`);
      }
      const fileOff = vaddrToFile(strtabVaddr);
      if (fileOff === null) {
        throw new SshError(
          'INVALID_INPUT',
          `DT_STRTAB vaddr 0x${strtabVaddr.toString(16)} not mapped by PT_LOAD in ${filePath}`,
        );
      }
      strtabBuf = await pread(fh, Number(strsz), Number(fileOff));
    }
    const cstr = (offset: bigint): string | null => {
      if (!strtabBuf) return null;
      const start = Number(offset);
      if (start < 0 || start >= strtabBuf.length) return null;
      const end = strtabBuf.indexOf(0, start);
      return strtabBuf.subarray(start, end === -1 ? strtabBuf.length : end).toString('utf8');
    };

    // Pass 2: resolve NEEDED/RPATH offsets against the string table.
    const needed = dynEntries
      .filter((e) => e.tag === BigInt(DT_NEEDED))
      .map((e) => cstr(e.val))
      .filter((s): s is string => Boolean(s));
    const rpaths = dynEntries
      .filter((e) => e.tag === BigInt(DT_RPATH) || e.tag === BigInt(DT_RUNPATH))
      .map((e) => cstr(e.val))
      .filter((s): s is string => Boolean(s))
      .flatMap((s) => s.split(/[:;]/))
      .filter((s) => s.length > 0);

    return { needed, rpaths, arch: MACHINES[machine] ?? 'other', bits };
  } finally {
    await fh.close();
  }
}

const SHT_STRTAB = 3;
const SHT_DYNSYM = 11;
const STT_FUNC = 2;
const STT_OBJECT = 1;
const MAX_SYMBOLS = 1_000_000;

/**
 * Parse .dynsym of a local ELF via section headers: undefined entries become
 * imports, defined entries with a nonzero value become exports. Positioned
 * reads keep memory use bounded to the symbol tables themselves.
 */
export async function parseElfSymbols(filePath: string): Promise<ElfSymbolInfo> {
  const fh = await fsPromises.open(filePath, fs.constants.O_RDONLY);
  try {
    const ident = await pread(fh, 16, 0);
    if (ident.length < 16 || ident[0] !== 0x7f || ident[1] !== 0x45 || ident[2] !== 0x4c || ident[3] !== 0x46) {
      throw new SshError('INVALID_INPUT', `Not an ELF file: ${filePath}`);
    }
    const bits = ident[4] === 2 ? (64 as const) : ident[4] === 1 ? (32 as const) : null;
    const le = ident[5] === 1;
    if (!bits || (ident[5] !== 1 && ident[5] !== 2)) {
      throw new SshError('INVALID_INPUT', `Unsupported ELF class/endianness in ${filePath}`);
    }

    const ehdr = await pread(fh, 64, 0);
    if (ehdr.length < 64) {
      throw new SshError('INVALID_INPUT', `Truncated ELF header in ${filePath}`);
    }
    const shoff = bits === 64 ? u64(ehdr, 40, le) : BigInt(u32(ehdr, 32, le));
    const shentsize = bits === 64 ? u16(ehdr, 58, le) : u16(ehdr, 46, le);
    const shnum = bits === 64 ? u16(ehdr, 60, le) : u16(ehdr, 48, le);
    if (
      shnum === 0 ||
      shnum > 4096 ||
      shentsize < (bits === 64 ? 64 : 40) ||
      shentsize * shnum > MAX_SHDR_BYTES
    ) {
      throw new SshError('INVALID_INPUT', `ELF has no usable section headers: ${filePath}`);
    }

    const shbuf = await pread(fh, shentsize * shnum, Number(shoff));
    if (shbuf.length < shentsize * shnum) {
      throw new SshError('INVALID_INPUT', `Truncated ELF section headers in ${filePath}`);
    }
    const sections = Array.from({ length: shnum }, (_, i) => {
      const sh = shbuf.subarray(i * shentsize, (i + 1) * shentsize);
      return bits === 64
        ? {
            type: u32(sh, 4, le),
            offset: u64(sh, 24, le),
            size: u64(sh, 32, le),
            link: u32(sh, 40, le),
            entsize: u64(sh, 56, le),
          }
        : {
            type: u32(sh, 4, le),
            offset: BigInt(u32(sh, 16, le)),
            size: BigInt(u32(sh, 20, le)),
            link: u32(sh, 24, le),
            entsize: BigInt(u32(sh, 36, le)),
          };
    });

    const dynsym = sections.find((s) => s.type === SHT_DYNSYM);
    if (!dynsym || dynsym.link >= shnum) {
      return { imports: [], exports: [] };
    }
    const strtabSec = sections[dynsym.link];
    if (strtabSec.type !== SHT_STRTAB) {
      throw new SshError('INVALID_INPUT', `.dynsym links to a non-STRTAB section in ${filePath}`);
    }
    const strtabSize = Number(strtabSec.size);
    if (strtabSize > MAX_STRTAB_BYTES) {
      throw new SshError('INVALID_INPUT', `.dynsym string table too large in ${filePath}: ${strtabSize} bytes`);
    }
    const strtab = await pread(fh, strtabSize, Number(strtabSec.offset));
    const cstr = (offset: number): string | null => {
      if (offset < 0 || offset >= strtab.length) return null;
      const end = strtab.indexOf(0, offset);
      return strtab.subarray(offset, end === -1 ? strtab.length : end).toString('utf8');
    };

    const entsize = dynsym.entsize !== 0n ? Number(dynsym.entsize) : bits === 64 ? 24 : 16;
    const minEntsize = bits === 64 ? 24 : 16;
    if (!Number.isSafeInteger(entsize) || entsize < minEntsize || entsize > 4096) {
      throw new SshError('INVALID_INPUT', `ELF .dynsym entry size out of range in ${filePath}: ${entsize}`);
    }
    const count = Math.min(
      Number(dynsym.size / BigInt(entsize)),
      MAX_SYMBOLS,
      Math.floor(MAX_SYMTAB_BYTES / entsize),
    );
    const symtab = await pread(fh, count * entsize, Number(dynsym.offset));
    if (symtab.length < count * entsize) {
      throw new SshError('INVALID_INPUT', `Truncated ELF symbol table in ${filePath}`);
    }
    const imports: ElfSymbol[] = [];
    const exports: ElfSymbol[] = [];
    for (let i = 0; i < count; i++) {
      const sym = symtab.subarray(i * entsize, (i + 1) * entsize);
      const nameOff = u32(sym, 0, le);
      if (nameOff === 0) continue; // null symbol
      let value: bigint;
      let size: number;
      let info: number;
      let shndx: number;
      if (bits === 64) {
        value = u64(sym, 8, le);
        size = Number(u64(sym, 16, le));
        info = sym[4];
        shndx = u16(sym, 6, le);
      } else {
        value = BigInt(u32(sym, 4, le));
        size = u32(sym, 8, le);
        info = sym[12];
        shndx = u16(sym, 14, le);
      }
      const name = cstr(nameOff);
      if (!name) continue;
      const type = info & 0xf;
      const kind: ElfSymbol['kind'] = type === STT_FUNC ? 'func' : type === STT_OBJECT ? 'object' : 'other';
      if (shndx === 0) imports.push({ name, address: '', size: 0, kind });
      else if (value !== 0n) {
        // Defined versioned symbols carry the version in .dynstr:
        // `foo@@GLIBC_2.2.5` is the default, `foo@GLIBC_2.34` is not.
        const at = name.indexOf('@');
        const versioned = at > 0;
        const versionDefault = versioned && name[at + 1] === '@';
        const version = versioned ? name.slice(at + (versionDefault ? 2 : 1)) : '';
        exports.push({
          name: versioned ? name.slice(0, at) : name,
          address: `0x${value.toString(16)}`,
          size,
          kind,
          ...(version ? { version, version_default: versionDefault } : {}),
        });
      }
    }
    return { imports, exports };
  } finally {
    await fh.close();
  }
}
