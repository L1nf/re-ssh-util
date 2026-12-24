import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { BlockReader, pread } from './binary-read.js';
import { SshError } from '../util/errors.js';

export interface PeDynamicInfo {
  /** DLL names from the import table, in descriptor order. */
  needed: string[];
  /** PE has no rpath equivalent; always empty. */
  rpaths: string[];
  /** x86-64, x86, aarch64, arm, or 'other'. */
  arch: string;
  bits: 32 | 64;
}

export interface PeSymbol {
  name: string;
  /** Export RVA as 0x-hex; empty for pure imports. */
  address: string;
  size: number;
  kind: 'func' | 'object' | 'other';
}

export interface PeSymbolInfo {
  imports: PeSymbol[];
  exports: PeSymbol[];
}

const PE_SIGNATURE = 0x00004550;
const PE32_MAGIC = 0x10b;
const PE32PLUS_MAGIC = 0x20b;
const DIRECTORY_EXPORT = 0;
const DIRECTORY_IMPORT = 1;

const MACHINES: Record<number, string> = {
  0x14c: 'x86',
  0x1c0: 'arm',
  0x1c4: 'arm',
  0x8664: 'x86-64',
  0xaa64: 'aarch64',
};

// Caps for header-supplied sizes: the parser reads untrusted binaries, so a
// crafted PE must not be able to make the server allocate gigabytes.
const MAX_SECTIONS = 96;
const MAX_OPTIONAL_HEADER = 512;
const MAX_IMPORT_DESCRIPTORS = 4096;
const MAX_THUNKS = 8192;
const MAX_EXPORTS = 1_000_000;
const MAX_DIRECTORY_BYTES = 16 * 1024 * 1024;
const MAX_DLL_NAME = 512;
const MAX_SYMBOL_NAME = 4096;

interface PeSection {
  va: number;
  vsize: number;
  rawSize: number;
  rawPtr: number;
}

interface PeHeaders {
  bits: 32 | 64;
  arch: string;
  sections: PeSection[];
  sizeOfHeaders: number;
  importRva: number;
  importSize: number;
  exportRva: number;
  exportSize: number;
}

/** Map an RVA to a file offset through the section table (or the header region). */
function rvaToOffset(h: PeHeaders, rva: number): number | null {
  if (!Number.isInteger(rva) || rva < 0) return null;
  if (rva < h.sizeOfHeaders) return rva;
  for (const s of h.sections) {
    const span = Math.max(s.vsize, s.rawSize);
    if (rva >= s.va && rva < s.va + span) {
      const delta = rva - s.va;
      // Past SizeOfRawData the section is zero-filled and has no file bytes;
      // keep scanning because overlapping virtual ranges are malformed but seen.
      if (s.rawPtr !== 0 && delta < s.rawSize) return s.rawPtr + delta;
    }
  }
  return null;
}

/** Read up to `length` bytes at an RVA; a short read (EOF) is not an error. */
async function readRvaPrefix(fh: fsPromises.FileHandle, h: PeHeaders, rva: number, length: number): Promise<Buffer | null> {
  const offset = rvaToOffset(h, rva);
  if (offset === null) return null;
  return pread(fh, length, offset);
}

/** Read exactly `length` bytes at an RVA; null when unmapped or truncated. */
async function readRvaExact(fh: fsPromises.FileHandle, h: PeHeaders, rva: number, length: number): Promise<Buffer | null> {
  const buf = await readRvaPrefix(fh, h, rva, length);
  return buf !== null && buf.length === length ? buf : null;
}

async function readCStrRva(
  reader: BlockReader,
  h: PeHeaders,
  rva: number,
  maxLen: number,
): Promise<string | null> {
  const offset = rvaToOffset(h, rva);
  if (offset === null) return null;
  const buf = await reader.read(offset, Math.min(maxLen + 1, 1024));
  const end = buf.indexOf(0);
  if (end === -1) return null; // unterminated within the bounded window
  return buf.subarray(0, end).toString('utf8');
}

async function readHeaders(fh: fsPromises.FileHandle, filePath: string): Promise<PeHeaders> {
  const dos = await pread(fh, 64, 0);
  if (dos.length < 64 || dos.readUInt16LE(0) !== 0x5a4d) {
    throw new SshError('INVALID_INPUT', `Not a PE file: ${filePath}`);
  }
  const peOffset = dos.readUInt32LE(0x3c);
  if (peOffset < 64 || peOffset > 0x00ffffff) {
    throw new SshError('INVALID_INPUT', `PE header offset out of range in ${filePath}`);
  }
  const signature = await pread(fh, 4, peOffset);
  if (signature.length < 4 || signature.readUInt32LE(0) !== PE_SIGNATURE) {
    throw new SshError('INVALID_INPUT', `Not a PE file: ${filePath}`);
  }
  const coff = await pread(fh, 20, peOffset + 4);
  if (coff.length < 20) {
    throw new SshError('INVALID_INPUT', `Truncated COFF header in ${filePath}`);
  }
  const machine = coff.readUInt16LE(0);
  const sectionCount = coff.readUInt16LE(2);
  const optionalSize = coff.readUInt16LE(16);
  if (sectionCount === 0 || sectionCount > MAX_SECTIONS) {
    throw new SshError('INVALID_INPUT', `PE has an unusable section count in ${filePath}: ${sectionCount}`);
  }
  if (optionalSize < 96 || optionalSize > MAX_OPTIONAL_HEADER) {
    throw new SshError('INVALID_INPUT', `PE optional header size out of range in ${filePath}: ${optionalSize}`);
  }
  const optional = await pread(fh, optionalSize, peOffset + 24);
  if (optional.length < optionalSize) {
    throw new SshError('INVALID_INPUT', `Truncated PE optional header in ${filePath}`);
  }
  const magic = optional.readUInt16LE(0);
  const bits = magic === PE32PLUS_MAGIC ? 64 : magic === PE32_MAGIC ? 32 : null;
  if (bits === null) {
    throw new SshError('INVALID_INPUT', `Unsupported PE optional header magic in ${filePath}: 0x${magic.toString(16)}`);
  }
  const directoryOffset = bits === 64 ? 112 : 96;
  const directoryCountOffset = bits === 64 ? 108 : 92;
  if (optionalSize < directoryOffset + 16) {
    throw new SshError('INVALID_INPUT', `PE optional header has no import/export directories in ${filePath}`);
  }
  const directoryCount = optional.readUInt32LE(directoryCountOffset);
  if (directoryCount < 2) {
    throw new SshError('INVALID_INPUT', `PE has no import/export data directories in ${filePath}`);
  }
  const sizeOfHeaders = optional.readUInt32LE(60);
  const sectionTable = await pread(fh, sectionCount * 40, peOffset + 24 + optionalSize);
  if (sectionTable.length < sectionCount * 40) {
    throw new SshError('INVALID_INPUT', `Truncated PE section table in ${filePath}`);
  }
  const sections: PeSection[] = [];
  for (let i = 0; i < sectionCount; i++) {
    const at = i * 40;
    const va = sectionTable.readUInt32LE(at + 12);
    const vsize = sectionTable.readUInt32LE(at + 8);
    const rawSize = sectionTable.readUInt32LE(at + 16);
    const rawPtr = sectionTable.readUInt32LE(at + 20);
    if (va === 0 || (vsize === 0 && rawSize === 0)) continue; // empty slot
    sections.push({ va, vsize, rawSize, rawPtr });
  }
  return {
    bits,
    arch: MACHINES[machine] ?? 'other',
    sections,
    sizeOfHeaders,
    importRva: optional.readUInt32LE(directoryOffset + DIRECTORY_IMPORT * 8),
    importSize: optional.readUInt32LE(directoryOffset + DIRECTORY_IMPORT * 8 + 4),
    exportRva: optional.readUInt32LE(directoryOffset + DIRECTORY_EXPORT * 8),
    exportSize: optional.readUInt32LE(directoryOffset + DIRECTORY_EXPORT * 8 + 4),
  };
}

/**
 * Parse the import directory of a local PE file (EXE/DLL). Only the DLL names
 * are needed for dependency closure; delay-load imports and API sets are out
 * of scope. Positioned reads keep memory bounded to the tables themselves.
 */
export async function parsePeDynamic(filePath: string): Promise<PeDynamicInfo> {
  const fh = await fsPromises.open(filePath, fs.constants.O_RDONLY);
  try {
    const headers = await readHeaders(fh, filePath);
    const reader = new BlockReader(fh);
    const needed: string[] = [];
    if (headers.importRva !== 0 && headers.importSize !== 0) {
      const directory = await readRvaPrefix(
        fh,
        headers,
        headers.importRva,
        Math.min(headers.importSize, MAX_DIRECTORY_BYTES),
      );
      if (!directory) {
        throw new SshError(
          'INVALID_INPUT',
          `Import directory RVA 0x${headers.importRva.toString(16)} is not mapped in ${filePath}`,
        );
      }
      const count = Math.min(Math.floor(directory.length / 20), MAX_IMPORT_DESCRIPTORS);
      for (let i = 0; i < count; i++) {
        const at = i * 20;
        const iltRva = directory.readUInt32LE(at);
        const nameRva = directory.readUInt32LE(at + 12);
        const iatRva = directory.readUInt32LE(at + 16);
        if (iltRva === 0 && nameRva === 0 && iatRva === 0) break; // null terminator
        if (nameRva === 0) continue;
        const name = await readCStrRva(reader, headers, nameRva, MAX_DLL_NAME);
        if (name) needed.push(name);
      }
    }
    return { needed, rpaths: [], arch: headers.arch, bits: headers.bits };
  } finally {
    await fh.close();
  }
}

/**
 * Parse imports and exports of a local PE file. Imports come from the import
 * table (ILT preferred, FirstThunk fallback); ordinal imports carry no name and
 * are skipped. Exports come from the export directory; forwarded exports are
 * skipped because their RVA points at a "DLL.Name" string, not code.
 */
export async function parsePeSymbols(filePath: string): Promise<PeSymbolInfo> {
  const fh = await fsPromises.open(filePath, fs.constants.O_RDONLY);
  try {
    const headers = await readHeaders(fh, filePath);
    const reader = new BlockReader(fh);
    const imports: PeSymbol[] = [];
    if (headers.importRva !== 0 && headers.importSize !== 0) {
      const directory = await readRvaPrefix(
        fh,
        headers,
        headers.importRva,
        Math.min(headers.importSize, MAX_DIRECTORY_BYTES),
      );
      if (!directory) {
        throw new SshError(
          'INVALID_INPUT',
          `Import directory RVA 0x${headers.importRva.toString(16)} is not mapped in ${filePath}`,
        );
      }
      const descriptorCount = Math.min(Math.floor(directory.length / 20), MAX_IMPORT_DESCRIPTORS);
      const entrySize = headers.bits === 64 ? 8 : 4;
      const ordinalFlag = headers.bits === 64 ? 1n << 63n : 1n << 31n;
      const nameRvaMask = headers.bits === 64 ? 0xffffffffn : 0x7fffffffn;
      for (let i = 0; i < descriptorCount; i++) {
        const at = i * 20;
        const iltRva = directory.readUInt32LE(at);
        const nameRva = directory.readUInt32LE(at + 12);
        const iatRva = directory.readUInt32LE(at + 16);
        if (iltRva === 0 && nameRva === 0 && iatRva === 0) break;
        const thunkRva = iltRva !== 0 ? iltRva : iatRva;
        if (thunkRva === 0) continue;
        const thunks = await readRvaPrefix(fh, headers, thunkRva, entrySize * MAX_THUNKS);
        if (!thunks) continue;
        for (let offset = 0; offset + entrySize <= thunks.length; offset += entrySize) {
          const value =
            headers.bits === 64 ? thunks.readBigUInt64LE(offset) : BigInt(thunks.readUInt32LE(offset));
          if (value === 0n) break;
          if (value & ordinalFlag) continue; // import by ordinal: no name to report
          const hintNameRva = Number(value & nameRvaMask);
          const name = await readCStrRva(reader, headers, hintNameRva + 2, MAX_SYMBOL_NAME);
          if (name) imports.push({ name, address: '', size: 0, kind: 'func' });
        }
      }
    }
    const exports = await readExports(reader, fh, headers, filePath);
    return { imports, exports };
  } finally {
    await fh.close();
  }
}

async function readExports(
  reader: BlockReader,
  fh: fsPromises.FileHandle,
  headers: PeHeaders,
  filePath: string,
): Promise<PeSymbol[]> {
  if (headers.exportRva === 0 || headers.exportSize === 0) return [];
  const directory = await readRvaExact(fh, headers, headers.exportRva, 40);
  if (!directory) {
    throw new SshError(
      'INVALID_INPUT',
      `Export directory RVA 0x${headers.exportRva.toString(16)} is not mapped in ${filePath}`,
    );
  }
  const numberOfFunctions = directory.readUInt32LE(20);
  const numberOfNames = directory.readUInt32LE(24);
  if (numberOfNames === 0 || numberOfFunctions === 0) return [];
  if (numberOfNames > MAX_EXPORTS || numberOfFunctions > MAX_EXPORTS) {
    throw new SshError('INVALID_INPUT', `Export table too large in ${filePath}`);
  }
  const functions = await readRvaExact(fh, headers, directory.readUInt32LE(28), numberOfFunctions * 4);
  const names = await readRvaExact(fh, headers, directory.readUInt32LE(32), numberOfNames * 4);
  const ordinals = await readRvaExact(fh, headers, directory.readUInt32LE(36), numberOfNames * 2);
  if (!functions || !names || !ordinals) return [];

  const exports: PeSymbol[] = [];
  for (let i = 0; i < numberOfNames; i++) {
    const ordinalIndex = ordinals.readUInt16LE(i * 2);
    if (ordinalIndex >= numberOfFunctions) continue;
    const rva = functions.readUInt32LE(ordinalIndex * 4);
    if (rva === 0) continue;
    // Forwarded exports store a "DLL.Name" string inside the export directory.
    if (rva >= headers.exportRva && rva < headers.exportRva + headers.exportSize) continue;
    const name = await readCStrRva(reader, headers, names.readUInt32LE(i * 4), MAX_SYMBOL_NAME);
    if (name) exports.push({ name, address: `0x${rva.toString(16)}`, size: 0, kind: 'func' });
  }
  return exports;
}
