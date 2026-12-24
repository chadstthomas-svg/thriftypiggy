import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { replaceFileSync } from './files.mjs';

// Keeps shrunk chats across restarts, one encrypted file each. The app holds the key, locked
// to the Windows account; without it nothing is written or read. Every failure here only
// costs a chat its saved copy, never a request.

const DAY = 86400000;
const TOUCH_EVERY = 3600000;

export function createChatStore({ dir, key, enabled = () => true, now = Date.now, keepDays = 7, max = 200, logger = console }) {
  const secret = Buffer.isBuffer(key) && key.length === 32 ? key : null;
  const known = new Map(); // file name -> time it was last marked as used
  const ready = () => Boolean(secret) && enabled();
  const nameOf = hash => `${createHmac('sha256', secret).update(hash).digest('hex').slice(0, 40)}.chat`;

  function files() {
    try { return readdirSync(dir).filter(name => name.endsWith('.chat')); } catch { return []; }
  }

  function open(name) {
    const data = readFileSync(join(dir, name));
    const decipher = createDecipheriv('aes-256-gcm', secret, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(name));
    decipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(gunzipSync(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()])));
  }

  function drop(name) {
    known.delete(name);
    try { rmSync(join(dir, name)); } catch { /* already gone */ }
  }

  function tidy() {
    const dated = files().map(name => { try { return [name, statSync(join(dir, name)).mtimeMs]; } catch { return [name, 0]; } }).sort((a, b) => b[1] - a[1]);
    dated.forEach(([name, used], index) => { if (index >= max || used < now() - keepDays * DAY) drop(name); });
  }

  return {
    available: Boolean(secret),
    // Only the app can work this out, because only it can unlock the key. Other programs and other people
    // on this PC reach the gateway too, and must not be able to read chats there.
    viewToken: secret ? createHmac('sha256', secret).update('view shrunk chats').digest('hex') : null,
    count: () => files().length,

    // Chats this process has not seen yet, oldest first: all of them at the start, and later
    // any that the previous gateway finished shrinking while it was closing down.
    fresh() {
      if (!ready()) return [];
      tidy();
      const found = [];
      let unreadable = 0;
      for (const name of files()) {
        if (known.has(name)) continue;
        try {
          const used = statSync(join(dir, name)).mtimeMs;
          const { hash, checkpoint } = open(name);
          known.set(name, used);
          found.push([used, hash, checkpoint]);
        } catch {
          known.set(name, 0);
          unreadable += 1;
        }
      }
      if (unreadable) logger.warn(`[gateway] ${unreadable} saved chats could not be read and were ignored.`);
      return found.sort((a, b) => a[0] - b[0]).map(([, hash, checkpoint]) => [hash, checkpoint]);
    },

    save(hash, checkpoint) {
      if (!ready()) return;
      try {
        const name = nameOf(hash);
        const nonce = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', secret, nonce);
        cipher.setAAD(Buffer.from(name));
        const body = Buffer.concat([cipher.update(gzipSync(JSON.stringify({ hash, checkpoint }))), cipher.final()]);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${name}.tmp`), Buffer.concat([nonce, cipher.getAuthTag(), body]), { mode: 0o600 });
        replaceFileSync(join(dir, `${name}.tmp`), join(dir, name));
        known.set(name, now());
        tidy();
      } catch (error) {
        logger.warn(`[gateway] a shrunk chat could not be saved: ${error.message}`);
      }
    },

    // A chat still in use must not expire.
    touch(hash) {
      if (!ready()) return;
      const name = nameOf(hash);
      if (!known.has(name) || now() - known.get(name) < TOUCH_EVERY) return;
      known.set(name, now());
      try { utimesSync(join(dir, name), new Date(now()), new Date(now())); } catch { known.delete(name); }
    },

    clear() {
      const all = files();
      all.forEach(drop);
      return all.length;
    }
  };
}
