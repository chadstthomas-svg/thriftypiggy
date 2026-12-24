import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isGlm } from '../routing.mjs';
import { look } from './edits.mjs';

// What this app knows about other AI apps: where they keep their settings, which addresses they talk
// to, and how the document tool is added. Nothing here changes a file; connections/index.mjs does that.
//
// found(place)           is the app on this PC?
// routes(place)          { routes: [{ id, name, file, path, upstream, ask }] } or { problem }
//                        `ask` marks a route that only works with the user's own API key, where the app
//                        cannot tell whether that is what they use
// tool(place, command)   { file, path, value } of the entry for the document tool
// place = { home, env, glm }

const OPENAI = 'https://api.openai.com/v1';
const LOCAL = /^https?:\/\/(?:127\.|localhost[:/]|\[::1\])/i;
const isHttp = value => { try { return /^https?:$/.test(new URL(value).protocol); } catch { return false; } };
const slug = text => text.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'provider';
/** An address this app wrote for a route, also by a copy on another port. */
export const isOurs = (url, id) => new RegExp(`^http://127\\.0\\.0\\.1:\\d+/r/${id.replace(/[^\w-]/g, '\\$&')}$`).test(url ?? '');

// Test copies run with a made-up home folder, and must not find the real apps through these.
const inHome = (folder, home, ...usual) => (folder?.toLowerCase().startsWith(home.toLowerCase()) ? folder : join(home, ...usual));

const claudeHome = ({ home, env }) => env.CLAUDE_CONFIG_DIR || join(home, '.claude');
const codexFile = ({ home, env }) => join(env.CODEX_HOME || join(home, '.codex'), 'config.toml');

// OpenCode has these built in, so its settings do not say where they are.
const OPENCODE = {
  anthropic: ['Anthropic', 'https://api.anthropic.com/v1', 'ANTHROPIC_API_KEY'], openai: ['OpenAI', OPENAI, 'OPENAI_API_KEY'],
  openrouter: ['OpenRouter', 'https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY'], deepseek: ['DeepSeek', 'https://api.deepseek.com', 'DEEPSEEK_API_KEY'],
  minimax: ['MiniMax', 'https://api.minimax.io/anthropic/v1', 'MINIMAX_API_KEY'], moonshotai: ['Moonshot AI', 'https://api.moonshot.ai/v1', 'MOONSHOT_API_KEY'],
  alibaba: ['Alibaba', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'DASHSCOPE_API_KEY'], groq: ['Groq', 'https://api.groq.com/openai/v1', 'GROQ_API_KEY'],
  mistral: ['Mistral', 'https://api.mistral.ai/v1', 'MISTRAL_API_KEY'], xai: ['xAI', 'https://api.x.ai/v1', 'XAI_API_KEY']
};
function opencodeFile({ home, env }) {
  if (env.OPENCODE_CONFIG) return env.OPENCODE_CONFIG;
  const folder = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
  // The last of these that exists has the final say in OpenCode as well.
  return ['opencode.jsonc', 'opencode.json', 'config.json'].map(name => join(folder, name)).find(file => existsSync(file)) ?? join(folder, 'opencode.json');
}
/** The providers someone signed in to with an API key. Only names and kinds are read, never the keys. */
async function opencodeSignIns({ home, env }) {
  try {
    const saved = JSON.parse(await readFile(join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode', 'auth.json'), 'utf8'));
    return Object.fromEntries(Object.entries(saved).map(([id, entry]) => [id, entry?.type]));
  } catch { return {}; }
}

/** Claude Desktop has moved its settings between versions; the newest file is the one in use. */
function desktopFile({ home, env }) {
  const local = inHome(env.LOCALAPPDATA, home, 'AppData', 'Local');
  const inside = (folder, ...rest) => { try { return readdirSync(folder).filter(name => /claude/i.test(name)).map(name => join(folder, name, ...rest)); } catch { return []; } };
  const age = file => { try { return statSync(file).mtimeMs; } catch { return 0; } };
  return [join(inHome(env.APPDATA, home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json'), ...inside(join(local, 'Claude-Data'), 'claude_desktop_config.json'),
    ...inside(join(local, 'Packages'), 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json')].filter(age).sort((a, b) => age(b) - age(a))[0] ?? null;
}

const stdio = ({ command, args }) => ({ command, args });

export const APPS = {
  'claude-code': {
    name: 'Claude Code', key: 'Anthropic API key', plan: 'Claude plan', again: 'Sessions you start from now on use it.',
    found: place => existsSync(claudeHome(place)),
    async routes(place) {
      const file = join(claudeHome(place), 'settings.json');
      const settings = await look(file, []) ?? {};
      const value = name => settings.env?.[name] ?? place.env[name];
      if (['BEDROCK', 'VERTEX', 'FOUNDRY'].some(cloud => /^(1|true)$/i.test(value(`CLAUDE_CODE_USE_${cloud}`) ?? ''))) return { problem: 'Claude Code goes through a cloud provider here, which cannot be routed.' };
      const now = value('ANTHROPIC_BASE_URL');
      if (now && LOCAL.test(now) && !isOurs(now, 'claude-code')) return { problem: 'Another program on this PC already handles Claude Code, DietCode for example. Two at once would undo each other, so turn that one off first.' };
      const ownKey = value('ANTHROPIC_API_KEY') || value('ANTHROPIC_AUTH_TOKEN') || settings.apiKeyHelper;
      return { routes: [{ id: 'claude-code', name: 'Claude Code', file, path: ['env', 'ANTHROPIC_BASE_URL'], now, upstream: 'https://api.anthropic.com', ask: !ownKey }] };
    },
    tool: (place, command) => ({ file: place.env.CLAUDE_CONFIG_DIR ? join(place.env.CLAUDE_CONFIG_DIR, '.claude.json') : join(place.home, '.claude.json'), path: ['mcpServers'], value: { type: 'stdio', ...stdio(command) } })
  },
  codex: {
    name: 'Codex', key: 'OpenAI API key', plan: 'ChatGPT account', again: 'Sessions you start from now on use it.',
    found: place => existsSync(codexFile(place)),
    async routes(place) {
      const file = codexFile(place);
      const settings = await look(file, []) ?? {};
      const routes = [];
      // Its own OpenAI entry works with a ChatGPT account or an API key; the settings do not say which.
      if (['openai', undefined].includes(settings.model_provider)) routes.push({ id: 'codex', name: 'Codex', file, path: ['openai_base_url'], now: settings.openai_base_url, upstream: OPENAI, ask: settings.forced_login_method !== 'api' });
      for (const [id, provider] of Object.entries(settings.model_providers ?? {})) {
        if (!isHttp(provider?.base_url) || isGlm(provider.base_url, place.glm)) continue;
        routes.push({ id: `codex-${slug(id)}`, name: `Codex, ${provider.name || id}`, file, path: ['model_providers', id, 'base_url'], now: provider.base_url, upstream: null, ask: provider.requires_openai_auth === 'true' });
      }
      return { routes };
    },
    tool: (place, command) => ({ file: codexFile(place), path: ['mcp_servers'], value: stdio(command) })
  },
  opencode: {
    name: 'OpenCode', again: 'Start OpenCode again to use it.',
    found: place => existsSync(opencodeFile(place)) || existsSync(join(place.env.XDG_DATA_HOME || join(place.home, '.local', 'share'), 'opencode')),
    async routes(place) {
      const file = opencodeFile(place);
      const settings = await look(file, []) ?? {};
      const signIns = await opencodeSignIns(place);
      const inUse = Object.keys(OPENCODE).filter(id => signIns[id] === 'api' || (!signIns[id] && place.env[OPENCODE[id][2]]));
      const routes = [];
      for (const id of new Set([...Object.keys(settings.provider ?? {}), ...Object.keys(settings.providers ?? {}), ...inUse])) {
        // Newer versions have another layout for the same thing and still take the old one.
        const newer = settings.providers && !settings.provider?.[id];
        const own = (newer ? settings.providers[id]?.settings : settings.provider?.[id]?.options)?.baseURL;
        const known = OPENCODE[id];
        if ((own === undefined && !known) || (own !== undefined && !isHttp(own)) || isGlm(own ?? known[1], place.glm) || (signIns[id] && signIns[id] !== 'api')) continue;
        const label = settings.provider?.[id]?.name ?? settings.providers?.[id]?.name ?? known?.[0] ?? id;
        routes.push({ id: `opencode-${slug(id)}`, name: `OpenCode, ${label}`, file, path: newer ? ['providers', id, 'settings', 'baseURL'] : ['provider', id, 'options', 'baseURL'], now: own, upstream: known?.[1] ?? null, ask: false });
      }
      return routes.length ? { routes } : { routes, problem: 'No provider with an API key was found in OpenCode. Add one there first.' };
    },
    async tool(place, { command, args }) {
      const file = opencodeFile(place);
      const newer = await look(file, ['mcp', 'servers']);
      return { file, path: newer ? ['mcp', 'servers'] : ['mcp'], value: { type: 'local', command: [command, ...args], ...(newer ? {} : { enabled: true }) } };
    }
  },
  cursor: {
    name: 'Cursor', again: 'Turn it on in Cursor under Settings, MCP.', why: "Cursor sends chats through its own servers, and those cannot reach this PC.",
    found: ({ home }) => existsSync(join(home, '.cursor')),
    tool: ({ home }, command) => ({ file: join(home, '.cursor', 'mcp.json'), path: ['mcpServers'], value: stdio(command) })
  },
  'claude-desktop': {
    name: 'Claude Desktop', again: 'Quit Claude Desktop and open it again to use it.', why: 'Claude Desktop uses your Claude plan, and plans only work directly.',
    found: place => Boolean(desktopFile(place)),
    tool: (place, command) => ({ file: desktopFile(place), path: ['mcpServers'], value: stdio(command) })
  }
};
