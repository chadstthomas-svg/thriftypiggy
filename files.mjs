import { renameSync } from 'node:fs';
import { rename } from 'node:fs/promises';

// Windows refuses to replace a file while another program is reading it. That lasts for
// milliseconds, so trying again is all it takes.
const PASSING = new Set(['EPERM', 'EACCES', 'EBUSY']);

export async function replaceFile(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (attempt >= 40 || !PASSING.has(error.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

/** For small files written while a request waits, so it gives up much sooner. */
export function replaceFileSync(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return renameSync(from, to);
    } catch (error) {
      if (attempt >= 5 || !PASSING.has(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}
