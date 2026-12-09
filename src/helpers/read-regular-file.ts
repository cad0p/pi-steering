// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Read a path a tool call names, without ever blocking pi's process.
 *
 * Steering rules run on pi's MAIN thread, inside the same process as
 * the TUI and every in-process subagent. A rule that calls
 * `readFileSync` on a path taken from a command (`--body-file`,
 * `-F body=@`, `--input`, a brief's green-run path, an edited file)
 * hands the agent a way to freeze all of pi: `/dev/stdin` (and
 * `/dev/fd/0`, `/proc/self/fd/0`, `/dev/tty`) is pi's own raw-mode
 * terminal, where a read-to-EOF never returns, and a FIFO with no
 * writer blocks inside `open` itself. Both happened on 2026-12-08/09:
 * `gh … --body-file /dev/stdin <<EOF` froze a pi session twice.
 *
 * So: open non-blocking (a FIFO opens at once instead of waiting for a
 * writer), `fstat` the OPENED descriptor (no stat/open race, symlinks
 * already followed) and read only a regular file. Anything else —
 * device, FIFO, socket, directory, missing path — throws, which every
 * caller already treats as "unreadable".
 *
 * See `src/INVARIANTS.md` (S4) for the invariant this module pins.
 */

import {
  closeSync,
  constants,
  promises as fsPromises,
  fstatSync,
  openSync,
  readFileSync,
  type Stats,
} from "node:fs";

/**
 * Default ceiling for a single read: 1 MiB.
 *
 * The size guard is not about memory so much as about TIME: this read
 * happens synchronously on pi's main thread, so an unbounded one lets a
 * single command-named path (`--body-file /var/log/syslog`) stall the
 * TUI. 1 MiB covers everything a rule legitimately inspects — PR / issue
 * bodies, briefs, commit messages, edited files are tens to hundreds of
 * KiB at most — and bounds the worst-case read at a few milliseconds
 * from page cache.
 *
 * It also sits 4x above pi-memory-budget's `bigSyncFs` flag threshold
 * (256 KiB), which is why a legitimately large body does not trip the
 * budget's diagnostics for the one read a rule is allowed to make;
 * callers that need more pass `maxBytes` explicitly and take the
 * main-thread cost knowingly.
 */
export const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;

/**
 * Options shared by every read in this module (and by
 * {@link PredicateContext.readFile}).
 */
export interface ReadRegularFileOptions {
  /**
   * Reject files whose size at open time exceeds this many bytes,
   * before any read. Defaults to {@link DEFAULT_MAX_FILE_BYTES}.
   */
  readonly maxBytes?: number;
}

/**
 * Open flags: `O_RDONLY` (obviously), `O_NONBLOCK` (a writer-less
 * FIFO opens immediately instead of parking in `open`, and a
 * terminal read could never spin forever), `O_NOCTTY` (never acquire a
 * controlling terminal from a device path).
 */
const OPEN_FLAGS =
  constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY;

/** Validate + default `opts.maxBytes` (fail loud on a typo'd limit). */
function resolveMaxBytes(opts?: ReadRegularFileOptions): number {
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError(
      `maxBytes must be a non-negative integer, got ${String(maxBytes)}`,
    );
  }
  return maxBytes;
}

/**
 * Gate the OPENED descriptor: only a regular file is safe to read to
 * EOF. `fstat` on the descriptor (not `stat` on the path) means the
 * check cannot race a swap and cannot be fooled by a symlink that
 * changes between the stat and the open.
 */
function assertReadableRegularFile(
  stats: Stats,
  path: string,
  maxBytes: number,
): void {
  if (!stats.isFile()) {
    throw new Error(
      `${path} is not a regular file; steering reads only regular files`,
    );
  }
  if (stats.size > maxBytes) {
    throw new Error(
      `${path} is ${stats.size} bytes, over the ${maxBytes}-byte read limit`,
    );
  }
}

/**
 * The contents of a regular file; throws for anything else (device,
 * FIFO, socket, directory, missing path) or a file larger than
 * `opts.maxBytes`.
 *
 * Synchronous BY DESIGN: predicates and `condition:` callbacks may be
 * sync. Use it only from trusted, bounded call sites — and never on a
 * path a tool call named without going through this function, which is
 * the whole point of the `O_NONBLOCK` + `fstat` dance (S4).
 */
export function readRegularFile(
  path: string,
  opts?: ReadRegularFileOptions,
): string {
  const maxBytes = resolveMaxBytes(opts);
  const fd = openSync(path, OPEN_FLAGS);
  try {
    assertReadableRegularFile(fstatSync(fd), path, maxBytes);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * {@link readRegularFile}, or `null` when the path cannot be read as a
 * regular file (missing, a device / FIFO / socket / directory, too
 * large, unreadable). The `null` contract is what
 * {@link PredicateContext.readFile} exposes to plugins.
 */
export function readRegularFileOrNull(
  path: string,
  opts?: ReadRegularFileOptions,
): string | null {
  try {
    return readRegularFile(path, opts);
  } catch {
    return null;
  }
}

/**
 * Promise-flavoured {@link readRegularFile}: the bytes are read on the
 * libuv threadpool, so pi's main thread stays free.
 *
 * The SAME open flags and the SAME `fstat`-on-the-handle gate apply —
 * that is what keeps a writer-less FIFO or a terminal device from
 * parking a threadpool thread forever (the reason `fs.promises.readFile`
 * on the path is not enough: it blocks in `open` for a FIFO, and reads
 * a terminal to EOF).
 *
 * Throws exactly where {@link readRegularFile} throws; `ctx.readFile`
 * projects that to `null`.
 */
export async function readRegularFileAsync(
  path: string,
  opts?: ReadRegularFileOptions,
): Promise<string> {
  const maxBytes = resolveMaxBytes(opts);
  const handle = await fsPromises.open(path, OPEN_FLAGS);
  try {
    assertReadableRegularFile(await handle.stat(), path, maxBytes);
    return await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
}
