import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaceFileSync } from '../files.mjs';
import { gatewayUrl, isGatewayUrl, isGlm, readRoutes, ROUTES_PATH, writeRoutes } from '../routing.mjs';
import { APPS, isOurs } from './apps.mjs';
import { change, drop, look, undo } from './edits.mjs';
import { connectZcode, disconnectZcode, zcodeStatus, zcodeToolPlace } from './zcode.mjs';

// Connects other AI apps to the gateway and gives them the document tool, and takes both back again.
// data/connections.json remembers what was changed; routes.json says where each address really goes.

export const TOOL_NAME = 'thriftypiggy';
/** How an AI app starts the document tool. */
export const toolCommand = () => ({ command: process.execPath, args: [fileURLToPath(new URL('../mcp.mjs', import.meta.url))] });

/** A problem whose text is meant for the user. */
export class ConnectionError extends Error {}

const ZCODE = { name: 'ZCode', again: 'New ZCode chats can use it.' };

export function createConnections({ path, routesPath = ROUTES_PATH, home = process.env.USERPROFILE || homedir(), env = process.env, glm = () => false, serial = task => task(), logger = console, command = toolCommand }) {
  const backups = join(dirname(path), 'app-backups');
  // apps: { <app>: { route: { records }, tool: { record } } }, names: { <route id>: { app, name } }, links: { <route id>: { name } }
  let state = { apps: {}, names: {}, links: {} };
  try { state = { ...state, ...JSON.parse(readFileSync(path, 'utf8')) }; } catch (error) { if (error.code !== 'ENOENT') logger.warn(`[gateway] connections.json was ignored: ${error.message}`); }
  const place = () => ({ home, env, glm: glm() });

  function save() {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    replaceFileSync(`${path}.tmp`, path);
  }
  const app = id => APPS[id] ?? (id === 'zcode' ? ZCODE : null) ?? (() => { throw new ConnectionError('That app is not known here.'); })();
  const keep = (id, part, value) => { state.apps[id] = { ...state.apps[id], [part]: value }; if (!value) delete state.apps[id][part]; save(); };

  /** Where the entry for the document tool goes, with our name at the end of its path. */
  async function toolPlace(id) {
    const { path: list, ...rest } = id === 'zcode' ? zcodeToolPlace(home, command()) : await APPS[id].tool(place(), command());
    return { ...rest, path: [...list, TOOL_NAME] };
  }

  async function toolStatus(id) {
    try {
      const { file, path: entry, value } = await toolPlace(id);
      const now = await look(file, entry);
      const text = JSON.stringify(now ?? '').replaceAll('\\\\', '\\');
      return { added: now !== undefined, current: now !== undefined && [value.command, value.args].flat().filter(Boolean).every(part => text.includes(part.replaceAll('\\\\', '\\'))) };
    } catch (error) { return { added: false, current: false, problem: error.message }; }
  }

  async function routeStatus(id) {
    if (id === 'zcode') return zcodeStatus({ glm: glm() });
    if (!APPS[id].routes) return null;
    try {
      const { routes, problem } = await APPS[id].routes(place());
      const known = await readRoutes(routesPath);
      const list = routes.map(route => ({ id: route.id, name: route.name, ask: route.ask, on: route.now === gatewayUrl(route.id), upstream: isOurs(route.now, route.id) ? known[route.id] ?? route.upstream : route.now ?? route.upstream }));
      const on = list.filter(route => route.on).length;
      return { on: on > 0, partly: on > 0 && list.some(route => !route.on && !route.ask), ask: list.some(route => route.ask), lost: !on && Boolean(state.apps[id]?.route), routes: list, ...(problem ? { problem } : {}) };
    } catch (error) { return { on: false, routes: [], problem: error.message }; }
  }

  async function status() {
    const list = [];
    for (const id of ['zcode', ...Object.keys(APPS)]) {
      const { name, key, plan, why, again } = app(id);
      const route = await routeStatus(id);
      const found = id === 'zcode' ? route.found : APPS[id].found(place());
      list.push({ id, name, found, again, ...(key ? { key, plan } : {}), ...(why ? { why } : {}), route: found ? route : null, tool: found ? await toolStatus(id) : null });
    }
    const routes = await readRoutes(routesPath);
    return { apps: list, links: Object.entries(state.links).map(([id, { name }]) => ({ id, name, baseUrl: routes[id] ?? null, address: gatewayUrl(id) })) };
  }

  /** Takes our address out of a setting when there is no note of what was there before. */
  async function forget({ id, file, path: setting, upstream }) {
    const before = (await readRoutes(routesPath))[id];
    if (before && before !== upstream) await change(file, [{ path: setting, value: before }], backups);
    else await drop(file, setting, backups);
  }

  async function takeBack(id) {
    const left = [];
    for (const record of state.apps[id]?.route?.records.toReversed() ?? []) left.push(...await undo(record));
    if (state.apps[id]?.route) keep(id, 'route', null);
    const { routes } = await APPS[id].routes(place());
    for (const route of routes ?? []) if (isOurs(route.now, route.id)) await forget(route);
    return left.length;
  }

  // The routes stay in routes.json after this, because sessions that are still open keep using them.
  const disconnect = id => serial(async () => {
    if (id === 'zcode') { await disconnectZcode(); return { left: 0 }; }
    if (!app(id).routes) throw new ConnectionError(`${app(id).name} is not routed.`);
    const left = await takeBack(id);
    logger.info(`[gateway] ${id} is no longer connected${left ? '; an address changed by someone else was left alone' : ''}`);
    return { left };
  });

  const connect = (id, { ownKey = false } = {}) => serial(async () => {
    if (id === 'zcode') { await connectZcode({ glm: glm() }); return { routes: [] }; }
    if (!app(id).routes) throw new ConnectionError(app(id).why);
    if (state.apps[id]?.route) await takeBack(id);
    let found = await APPS[id].routes(place());
    for (const route of found.routes ?? []) if (isOurs(route.now, route.id)) await forget(route);
    found = await APPS[id].routes(place());
    if (found.problem) throw new ConnectionError(found.problem);
    const chosen = found.routes.filter(route => (ownKey || !route.ask) && (route.now ?? route.upstream));
    if (!chosen.length) throw new ConnectionError(`${app(id).name} has nothing here that can be routed. A ${app(id).plan} only works directly.`);
    // Where it really goes is written first, so the app never points at an address nobody knows.
    const routes = await readRoutes(routesPath);
    for (const route of chosen) {
      routes[route.id] = (route.now ?? route.upstream).replace(/\/+$/, '');
      state.names[route.id] = { app: id, name: route.name };
    }
    await writeRoutes(routes, routesPath);
    save();
    const records = [];
    for (const file of new Set(chosen.map(route => route.file))) {
      records.push(await change(file, chosen.filter(route => route.file === file).map(route => ({ path: route.path, value: gatewayUrl(route.id) })), backups));
      keep(id, 'route', { at: new Date().toISOString(), records });
    }
    logger.info(`[gateway] ${id} is connected: ${chosen.map(route => route.id).join(', ')}`);
    return { routes: chosen.map(route => route.id) };
  });

  const setTool = (id, on) => serial(async () => {
    app(id);
    if (state.apps[id]?.tool) { await undo(state.apps[id].tool.record); keep(id, 'tool', null); }
    const { file, path: entry, value } = await toolPlace(id);
    // Also one that is there without a note, such as an entry an older version made.
    if (await look(file, entry) !== undefined) await drop(file, entry, backups);
    if (on) keep(id, 'tool', { record: await change(file, [{ path: entry, value }], backups) });
    logger.info(`[gateway] the document tool was ${on ? 'added to' : 'removed from'} ${id}`);
  });

  /** After the program has moved to another folder or brings its own Node.js, the entries it made still name the old place. */
  async function refreshTools() {
    for (const id of Object.keys(state.apps)) {
      if (!state.apps[id].tool) continue;
      const now = await toolStatus(id);
      // One the user removed in the app itself stays removed.
      if (now.added && !now.current) await setTool(id, true).catch(error => logger.warn(`[gateway] the document tool of ${id} still points at an old folder: ${error.message}`));
    }
  }

  const addLink = ({ name, baseUrl }) => serial(async () => {
    const label = typeof name === 'string' ? name.trim().slice(0, 60) : '';
    let url;
    try { url = new URL(String(baseUrl).trim()); } catch { /* reported below */ }
    if (!label) throw new ConnectionError('Give it a name.');
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.search || url.hash) throw new ConnectionError('Paste the full address the app uses now, starting with https://.');
    if (isGatewayUrl(url.href)) throw new ConnectionError('That is an address of this app already. Paste the original one.');
    if (isGlm(url.href, glm())) throw new ConnectionError('GLM subscriptions only work in their own apps. With a normal GLM key, turn on GLM under Providers first.');
    const routes = await readRoutes(routesPath);
    const base = `link-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'app'}`;
    let id = base;
    for (let next = 2; Object.hasOwn(routes, id); next += 1) id = `${base}-${next}`;
    routes[id] = url.href.replace(/\/+$/, '');
    await writeRoutes(routes, routesPath);
    state.links[id] = { name: label };
    state.names[id] = { app: null, name: label };
    save();
    return { id, name: label, baseUrl: routes[id], address: gatewayUrl(id) };
  });

  const removeLink = id => serial(async () => {
    if (!Object.hasOwn(state.links, id)) throw new ConnectionError('That address is gone already.');
    delete state.links[id];
    save();
    const routes = await readRoutes(routesPath);
    delete routes[id];
    await writeRoutes(routes, routesPath);
  });

  return {
    status, connect, disconnect, setTool, refreshTools, addLink, removeLink,
    /** Every route of an app other than ZCode, also earlier ones, which old activity still mentions. */
    names: () => Object.entries(state.names).map(([id, { app: owner, name }]) => ({ id, name, app: owner ? APPS[owner]?.name ?? owner : null })),
    /** The app behind a route while it is connected. */
    owner: route => { const owner = state.names[route]?.app; return owner && state.apps[owner]?.route ? { id: owner, name: APPS[owner].name, plan: APPS[owner].plan } : null; },
    /** Puts every app back the way it was, also where the note of it was lost. Goes on after a problem and says what did not work. */
    async restoreAll() {
      const problems = [];
      const back = [];
      for (const id of ['zcode', ...Object.keys(APPS)]) {
        const attempt = async work => { try { await work(); back.push(app(id).name); } catch (error) { problems.push(`${app(id).name}: ${error.message}`); } };
        const route = await routeStatus(id);
        if (route?.on || state.apps[id]?.route) await attempt(() => disconnect(id));
        // Also when none of its providers is connected right now, so that new ones stay direct too.
        else if (id === 'zcode' && route.found) await disconnect(id).catch(() => {});
        if (state.apps[id]?.tool || (await toolStatus(id)).added) await attempt(() => setTool(id, false));
      }
      return { problems, back: [...new Set(back)] };
    }
  };
}
