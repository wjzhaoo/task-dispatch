'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID: id} = require('node:crypto');

// [AI-added] 2026-09-22 09:20: Only rename contention is automatically retryable.
class StorageWriteError extends Error {
  constructor(cause, file, tmp, retryable) {
    super(cause.message, {cause});
    this.name = 'StorageWriteError';
    this.code = cause.code;
    this.file = file;
    this.temporaryFile = tmp;
    this.retryable = retryable;
  }
}

function atomic(file, value, options = {}) {
  const io = options.io || fs;
  const wait = options.wait || (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const tmp = file + '.' + id() + '.tmp';
  const contention = error => ['EPERM','EBUSY'].includes(error.code);
  let complete = false;
  try {
    io.mkdirSync(path.dirname(file), {recursive:true});
    const fd = io.openSync(tmp, 'wx', 0o600);
    try {
      io.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
      io.fsyncSync(fd);
    } finally { io.closeSync(fd); }
    complete = true;
    const delays = [20, 60, 120];
    for (let n = 0; ; n++) {
      try { io.renameSync(tmp, file); return; }
      catch (error) {
        if (!contention(error) || n === delays.length) throw error;
        wait(delays[n]);
      }
    }
  } catch (error) {
    // A complete failed replacement is retained for diagnosis. Keep the target intact.
    if (!complete) { try { io.unlinkSync(tmp); } catch {} }
    throw new StorageWriteError(error, file, tmp, complete && contention(error));
  }
}

module.exports = {atomic, StorageWriteError};
