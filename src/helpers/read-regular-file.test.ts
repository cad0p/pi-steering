// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Unit tests for `read-regular-file.ts` — the S4 primitive.
 *
 * The dangerous cases are the NON-regular ones: a path a tool call
 * named can be a terminal (`/dev/stdin` inside pi is pi's own raw-mode
 * TTY), a FIFO, a device, a directory. A naive `readFileSync` blocks
 * forever on the first two, which froze real sessions twice on
 * 2026-12-08/09. Here a block would hang this suite — the child-process
 * regression in `../readfile-freeze.test.ts` is the test that pins the
 * no-hang property with a timeout.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  DEFAULT_MAX_FILE_BYTES,
  readRegularFile,
  readRegularFileAsync,
  readRegularFileOrNull,
} from "./read-regular-file.ts";

let dir: string;
let fifo: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-steering-read-regular-"));
  fifo = join(dir, "body.fifo");
  execFileSync("mkfifo", [fifo]);
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("readRegularFile: regular files", () => {
  it("returns the UTF-8 contents", () => {
    const file = join(dir, "body.md");
    writeFileSync(file, "closes #1\n");
    assert.equal(readRegularFile(file), "closes #1\n");
    assert.equal(readRegularFileOrNull(file), "closes #1\n");
  });

  it("reads a file of exactly maxBytes", () => {
    const file = join(dir, "exact.md");
    writeFileSync(file, "x".repeat(16));
    assert.equal(readRegularFile(file, { maxBytes: 16 }).length, 16);
  });

  it("rejects a file one byte over maxBytes without reading it", () => {
    const file = join(dir, "big.md");
    writeFileSync(file, "x".repeat(17));
    assert.throws(
      () => readRegularFile(file, { maxBytes: 16 }),
      /17 bytes, over the 16-byte read limit/,
    );
    assert.equal(readRegularFileOrNull(file, { maxBytes: 16 }), null);
  });

  it("defaults the cap to DEFAULT_MAX_FILE_BYTES", () => {
    assert.equal(DEFAULT_MAX_FILE_BYTES, 1024 * 1024);
  });

  it("rejects a nonsense maxBytes instead of silently reading everything", () => {
    const file = join(dir, "body-2.md");
    writeFileSync(file, "x");
    assert.throws(() => readRegularFile(file, { maxBytes: -1 }), TypeError);
    assert.throws(() => readRegularFile(file, { maxBytes: 1.5 }), TypeError);
  });
});

describe("readRegularFile: non-regular paths throw instead of blocking", () => {
  it("rejects a missing path", () => {
    const missing = join(dir, "nope.md");
    assert.throws(() => readRegularFile(missing), /ENOENT/);
    assert.equal(readRegularFileOrNull(missing), null);
  });

  it("rejects a directory", () => {
    assert.throws(() => readRegularFile(dir), /not a regular file/);
    assert.equal(readRegularFileOrNull(dir), null);
  });

  it("rejects a character device (/dev/null — the /dev/stdin, /dev/tty class)", () => {
    assert.throws(() => readRegularFile("/dev/null"), /not a regular file/);
    assert.equal(readRegularFileOrNull("/dev/null"), null);
  });

  it("rejects a FIFO with no writer at once (the /dev/stdin stand-in)", () => {
    assert.throws(() => readRegularFile(fifo), /not a regular file/);
    assert.equal(readRegularFileOrNull(fifo), null);
  });
});

describe("readRegularFileAsync: same gate, off the main thread", () => {
  it("reads a regular file", async () => {
    const file = join(dir, "async-body.md");
    writeFileSync(file, "closes #2\n");
    assert.equal(await readRegularFileAsync(file), "closes #2\n");
  });

  it("rejects a writer-less FIFO without parking a threadpool thread", async () => {
    // fs.promises.readFile on this path would block in open(); the
    // O_NONBLOCK open + fstat gate is what keeps libuv free.
    await assert.rejects(readRegularFileAsync(fifo), /not a regular file/);
  });

  it("rejects a character device and a missing path", async () => {
    await assert.rejects(
      readRegularFileAsync("/dev/null"),
      /not a regular file/,
    );
    await assert.rejects(
      readRegularFileAsync(join(dir, "nope-async.md")),
      /ENOENT/,
    );
  });

  it("rejects a file over maxBytes before reading it", async () => {
    const file = join(dir, "async-big.md");
    writeFileSync(file, "x".repeat(17));
    await assert.rejects(
      readRegularFileAsync(file, { maxBytes: 16 }),
      /over the 16-byte read limit/,
    );
  });
});
