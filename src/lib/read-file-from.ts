import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

/**
 * The bytes of `path` from `offset` to its current end; empty when nothing
 * was added. Append-only files (the pane capture, the event log) only grow
 * during a run, so reading the whole file to keep its tail got slower with
 * every step. Throws when the file cannot be opened.
 */
export function readFileFrom(path: string, offset: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const length = fstatSync(fd).size - offset;
    if (length <= 0) return Buffer.alloc(0);
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, offset + read);
      if (n === 0) break;
      read += n;
    }
    return buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}
