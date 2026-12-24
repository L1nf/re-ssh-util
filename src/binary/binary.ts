import fsPromises from 'node:fs/promises';
import { parseElfDynamic, parseElfSymbols } from './elf.js';
import { SshError } from '../util/errors.js';
import { parseMachoDynamic, parseMachoSymbols } from './macho.js';
import { parsePeDynamic, parsePeSymbols } from './pe.js';

export type BinaryFormat = 'elf' | 'pe' | 'macho';

export interface BinaryDynamicInfo {
  format: BinaryFormat;
  /** ELF DT_NEEDED, PE import-table DLL names, or Mach-O install names, in file order. */
  needed: string[];
  /** ELF rpath/$ORIGIN or Mach-O LC_RPATH entries; always empty for PE. */
  rpaths: string[];
  /** x86-64, x86, aarch64, arm, riscv64, loongarch64, or 'other'. */
  arch: string;
  bits: 32 | 64;
}

export interface BinarySymbol {
  name: string;
  /** ELF/Mach-O virtual address or PE export RVA as 0x-hex; empty for pure imports. */
  address: string;
  size: number;
  kind: 'func' | 'object' | 'other';
  /** Version from a versioned ELF export, when present. */
  version?: string;
  /** True for the default ELF version (`name@@version`). */
  version_default?: boolean;
}

export interface BinarySymbolInfo {
  imports: BinarySymbol[];
  exports: BinarySymbol[];
  /** 'va' for ELF/Mach-O (link-time virtual address), 'rva' for PE. */
  address_kind: 'va' | 'rva';
}

/** Identify the container format from its magic; 'unknown' covers everything else. */
export async function detectBinaryFormat(filePath: string): Promise<BinaryFormat | 'unknown'> {
  const fh = await fsPromises.open(filePath, 'r');
  try {
    const head = Buffer.alloc(4);
    const { bytesRead } = await fh.read(head, 0, 4, 0);
    if (bytesRead >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
      return 'elf';
    }
    if (bytesRead >= 2 && head[0] === 0x4d && head[1] === 0x5a) return 'pe';
    if (bytesRead < 4) return 'unknown';
    const le = head.readUInt32LE(0);
    const be = head.readUInt32BE(0);
    if (
      le === 0xfeedface ||
      le === 0xfeedfacf ||
      be === 0xfeedface ||
      be === 0xfeedfacf ||
      be === 0xcafebabe ||
      be === 0xcafebabf
    ) {
      return 'macho';
    }
    return 'unknown';
  } finally {
    await fh.close();
  }
}

/** Format-agnostic dependency info for dependency closure work. */
export async function parseBinaryDynamic(filePath: string): Promise<BinaryDynamicInfo> {
  const format = await detectBinaryFormat(filePath);
  if (format === 'elf') return { format, ...(await parseElfDynamic(filePath)) };
  if (format === 'pe') return { format, ...(await parsePeDynamic(filePath)) };
  if (format === 'macho') return { format, ...(await parseMachoDynamic(filePath)) };
  throw new SshError('INVALID_INPUT', `Not an ELF, PE or Mach-O binary: ${filePath}`);
}

/** Format-agnostic imports/exports for cross-library symbol resolution. */
export async function parseBinarySymbols(filePath: string): Promise<BinarySymbolInfo> {
  const format = await detectBinaryFormat(filePath);
  if (format === 'elf') return { ...(await parseElfSymbols(filePath)), address_kind: 'va' };
  if (format === 'pe') return { ...(await parsePeSymbols(filePath)), address_kind: 'rva' };
  if (format === 'macho') return { ...(await parseMachoSymbols(filePath)), address_kind: 'va' };
  throw new SshError('INVALID_INPUT', `Not an ELF, PE or Mach-O binary: ${filePath}`);
}
