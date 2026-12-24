import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { Transform } from 'node:stream';

export interface DecompressSpec {
  magic: Buffer;
  /** File-name extension (with dot) this format usually carries. */
  ext: string;
  /** Decompressor binary invoked as `<bin> -dc <src>` writing raw to stdout. */
  bin: string;
}

export const DECOMPRESS_SPECS: readonly DecompressSpec[] = [
  { magic: Buffer.from([0x1f, 0x8b]), ext: '.gz', bin: 'gzip' },
  { magic: Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]), ext: '.xz', bin: 'xz' },
  { magic: Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), ext: '.zst', bin: 'zstd' },
  { magic: Buffer.from([0x42, 0x5a, 0x68]), ext: '.bz2', bin: 'bzip2' },
];

export function detectCompression(head: Buffer): DecompressSpec | null {
  return (
    DECOMPRESS_SPECS.find((s) => head.length >= s.magic.length && head.subarray(0, s.magic.length).equals(s.magic)) ??
    null
  );
}

/**
 * Decompress src into dst via `<bin> -dc`; binary-safe (streamed, never
 * utf8-decoded). `maxBytes` caps the decompressed output so a compressed
 * bomb cannot fill the disk; 0 disables the cap.
 */
export function decompressToFile(
  bin: string,
  src: string,
  dst: string,
  timeoutMs: number,
  maxBytes = 0,
): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, ['-dc', src], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = createWriteStream(dst);
    let stderr = '';
    let done = false;
    let limitExceeded = false;
    const finish = (ok: boolean, reason = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok, stderr: [reason, stderr.slice(0, 300)].filter(Boolean).join(': ') });
    };
    const cleanup = () => out.destroy();
    const fail = (reason: string) => {
      child.kill('SIGKILL');
      cleanup();
      const message = limitExceeded ? `decompressed output exceeds the ${maxBytes}-byte limit` : reason;
      fs.rm(dst, { force: true }).catch(() => {}).finally(() => finish(false, message));
    };
    const timer = setTimeout(() => {
      fail(`timed out after ${timeoutMs} ms`);
    }, timeoutMs);
    timer.unref?.();

    let written = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        written += chunk.length;
        if (maxBytes > 0 && written > maxBytes) {
          limitExceeded = true;
          callback(new Error(`decompressed output exceeds the ${maxBytes}-byte limit`));
          return;
        }
        callback(null, chunk);
      },
    });
    counter.on('error', (err) => fail(err.message));

    // end:false — the close handler below owns out.end(); pipe's automatic
    // end would race it and fire ERR_STREAM_ALREADY_FINISHED on the writer.
    child.stdout.pipe(counter).pipe(out, { end: false });
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    out.on('error', () => fail('write failed'));
    child.on('error', () => fail(`failed to start ${bin}`));
    child.on('close', (code) => {
      if (code !== 0) {
        fail(`${bin} exited with code ${code}`);
        return;
      }
      if (out.writableEnded) finish(true);
      else out.end(() => finish(true));
    });
  });
}
