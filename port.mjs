import { readFileSync } from 'node:fs';

// The port is kept in .env, next to the program. AI apps start mcp.mjs without any settings, so it is
// looked up there as well. Installs from before this had none written down and use 8788.
const DEFAULT = 8788;
function written() {
  try { return Number(/^GATEWAY_PORT=(\d+)\s*$/m.exec(readFileSync(new URL('./.env', import.meta.url), 'utf8'))?.[1]) || DEFAULT; } catch { return DEFAULT; }
}
export const PORT = Number(process.env.GATEWAY_PORT) || written();
/** Copies started by a test get another port than the one written down. Only the real one may change other apps' settings by itself. */
export const LIVE = PORT === written();
