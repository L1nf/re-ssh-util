import fsPromises from 'node:fs/promises';

/** Positioned read that tolerates a short read at EOF. */
export async function pread(fh: fsPromises.FileHandle, length: number, position: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(buf, done, length - done, position + done);
    if (bytesRead === 0) break;
    done += bytesRead;
  }
  return done === length ? buf : buf.subarray(0, done);
}

export function readU16(buf: Buffer, offset: number, le: boolean): number {
  return le ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
}

export function readU32(buf: Buffer, offset: number, le: boolean): number {
  return le ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
}

export function readU64(buf: Buffer, offset: number, le: boolean): bigint {
  return le ? buf.readBigUInt64LE(offset) : buf.readBigUInt64BE(offset);
}

/** NUL-terminated string inside [start, end); null when unterminated or out of range. */
export function readCString(buf: Buffer, start: number, end: number): string | null {
  if (start < 0 || start >= end || end > buf.length) return null;
  const slice = buf.subarray(start, end);
  const nul = slice.indexOf(0);
  if (nul === -1) return null;
  return slice.subarray(0, nul).toString('utf8');
}

const DEFAULT_BLOCK_SIZE = 64 * 1024;
// Bounds memory for crafted binaries whose names are scattered across the
// whole file: 256 * 64 KiB = 16 MiB per parser invocation.
const MAX_CACHED_BLOCKS = 256;

/**
 * Block-cached positioned reads for many short reads from one file (e.g. one
 * C string per PE import/export name). Names usually cluster on a few pages,
 * so this turns one syscall per name into one per touched block.
 */
export class BlockReader {
  private readonly blocks = new Map<number, Buffer>();

  constructor(
    private readonly fh: fsPromises.FileHandle,
    private readonly blockSize = DEFAULT_BLOCK_SIZE,
  ) {}

  /** Read up to `length` bytes at absolute `offset`; short at EOF. */
  async read(offset: number, length: number): Promise<Buffer> {
    if (!Number.isInteger(offset) || offset < 0 || length <= 0) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    let pos = offset;
    const end = offset + length;
    while (pos < end) {
      const blockNo = Math.floor(pos / this.blockSize);
      let block = this.blocks.get(blockNo);
      if (!block) {
        block = await pread(this.fh, this.blockSize, blockNo * this.blockSize);
        if (block.length === 0) break;
        // Map preserves insertion order: evict the oldest block instead of
        // dropping the whole cache, which would thrash on scattered names.
        if (this.blocks.size >= MAX_CACHED_BLOCKS) {
          const oldest = this.blocks.keys().next().value;
          if (oldest !== undefined) this.blocks.delete(oldest);
        }
        this.blocks.set(blockNo, block);
      }
      const inBlock = pos - blockNo * this.blockSize;
      if (inBlock >= block.length) break;
      const take = Math.min(end - pos, block.length - inBlock);
      parts.push(block.subarray(inBlock, inBlock + take));
      pos += take;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }
}
