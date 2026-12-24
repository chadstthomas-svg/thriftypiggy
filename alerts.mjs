import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { replaceFileSync } from './files.mjs';
import { SECRET } from './compactor.mjs';

// Things only the user can fix or decide: a used-up quota, a rejected key, a question. Each is reported
// once, stays visible until it is settled, and is not announced again within a day.

const QUIET_MS = 24 * 3600000;
const NEWS_MS = 24 * 3600000;

/** The provider's own explanation, shortened and without anything that looks like a key. */
export function reasonFrom(text) {
  let message = text;
  try {
    const body = JSON.parse(text);
    message = body.error?.message ?? body.message ?? body.detail ?? (typeof body.error === 'string' ? body.error : '');
  } catch { if (/<html|<!doctype/i.test(text)) return ''; }
  if (typeof message !== 'string') message = JSON.stringify(message) ?? '';
  return message.replace(SECRET, '[key]').replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** 'quota', 'key' or null. Short rate limits pass by themselves, so they are not a problem to report. */
export function classify(status, reason = '') {
  if (status === 401) return 'key';
  if (status === 402) return 'quota';
  const brief = /per[- ](?:second|minute)|\b[rt]pm\b|(?:try again|retry) (?:in|after) [\d.]+ ?m?s/i.test(reason);
  if ([400, 403, 429].includes(status) && !brief && /quota|insufficient.{0,20}(?:balance|credit|fund)|out of credit|billing|usage limit|exhausted/i.test(reason)) return 'quota';
  if (status === 403 && /api[- ]?key|credential|unauthori[sz]ed|authenticat/i.test(reason)) return 'key';
  return null;
}

export function createAlerts({ path = null, now = Date.now, logger = console } = {}) {
  let state = { open: {}, told: {} };
  let stopped = false;
  if (path) {
    try { const saved = JSON.parse(readFileSync(path, 'utf8')); state = { open: saved.open ?? {}, told: saved.told ?? {} }; } catch { /* none yet */ }
  }

  function write() {
    if (!path || stopped) return;
    for (const [id, at] of Object.entries(state.told)) if (now() - at > QUIET_MS && !state.open[id]) delete state.told[id];
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.tmp`, JSON.stringify(state));
      replaceFileSync(`${path}.tmp`, path);
    } catch (error) {
      logger.warn(`[gateway] could not save notices: ${error.message}`);
    }
  }

  function raise(provider, kind, text = '', name = '') {
    if (stopped) return;
    const id = `${kind}|${provider}`;
    if (state.open[id]?.text === text) return;
    state.open[id] = { at: state.open[id]?.at ?? now(), provider, kind, text, name, shown: state.open[id]?.shown ?? now() - (state.told[id] ?? 0) < QUIET_MS, hidden: state.open[id]?.hidden ?? false };
    write();
  }

  function mark(ids, field) {
    for (const id of ids) {
      if (!state.open[id]) continue;
      state.open[id][field] = true;
      if (field === 'shown') state.told[id] = now();
      if (field === 'hidden' && ['added', 'plan'].includes(state.open[id].kind)) delete state.open[id];
    }
    write();
  }

  return {
    raise,
    /** A request worked, so whatever was wrong with this provider is over. */
    clear(provider) {
      const over = ['quota', 'key'].map(kind => `${kind}|${provider}`).filter(id => state.open[id]);
      if (stopped || !over.length) return;
      for (const id of over) delete state.open[id];
      write();
    },
    /** The user has answered. */
    answered(provider) { if (state.open[`question|${provider}`]) { delete state.open[`question|${provider}`]; write(); } },
    shown: ids => mark(ids, 'shown'),
    hide: ids => mark(ids, 'hidden'),
    list() {
      const old = Object.keys(state.open).filter(id => state.open[id].kind === 'added' && now() - state.open[id].at > NEWS_MS);
      if (old.length) { for (const id of old) delete state.open[id]; write(); }
      return Object.entries(state.open).map(([id, notice]) => ({ id, ...notice })).sort((a, b) => b.at - a.at);
    },
    stop() { stopped = true; }
  };
}
