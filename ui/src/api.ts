import { useCallback, useEffect, useRef, useState } from "react";

export interface Totals {
  requests: number; errors: number; compacted: number; before: number; after: number; input: number; cached: number; output: number;
  metered: number; compactions: number; failures: number; toolcalls: number; ms: number; saved: number; percentSaved: number; cacheRate: number | null;
  /** Dollars paid per token, for `priced` requests. */
  priced: number; paid: number; full: number; reply: number; cacheCut: number; moneySaved: number;
  /** Plans and own hardware charge nothing per token. For `valued` requests to them: what the same tokens cost at list price. */
  valued: number; worth: number; worthFull: number; worthSaved: number;
}
export type Price = { source: string; paid: number; full: number; reply: number; cacheCut: number } | { source: string; as: string; worth: number; worthFull: number };
/** Dollars with and without shrinking. `listed` ones are only a value at list price; nobody paid them. */
export interface Money { now: number; full: number; saved: number; listed: boolean }
export const moneyOf = (t: Totals): Money | null => (t.priced ? { now: t.paid, full: t.full, saved: t.moneySaved, listed: false } : t.valued ? { now: t.worth, full: t.worthFull, saved: t.worthSaved, listed: true } : null);
export const moneyIn = (price: Price | null | undefined): Money | null => {
  if (!price) return null;
  const [now, full, listed] = "worth" in price ? [price.worth, price.worthFull, true] : [price.paid, price.full, false];
  return { now, full, saved: full - now, listed };
};
export type Billing = "list" | "plan" | "own";
export interface Trend { at: number; sent: number; saved: number }
export interface GatewayInfo { pid: number; startedAt: string; scaledownKeyConfigured: boolean; compactionEnabled: boolean; compacting: number; version: string; canRemember: boolean; savedChats: number; welcomed: boolean }
export type Range = "24h" | "7d" | "30d";
export interface Slot extends Totals { at: number; sent: number }
export interface Overview {
  gateway: GatewayInfo; range: Range; unit: "hour" | "day"; series: Slot[]; heat: number[][]; since: number; pricesFrom: number;
  /** Savings before this time were counted too high. */
  recounted: number;
  totals: Totals; previous: Totals; lifetime: Totals; providers: Record<string, Totals & { billing: Billing; trend: Trend[] }>;
}
/** What filled a request. */
export interface Parts { system: number; tools: number; shrunk: number; earlier: number; recent: number; toolCount: number }
/** Where a provider's chats start to shrink, and why there. `window` is the model's limit in its own tokens, `room` in estimated ones. */
export interface ShrinkPlan { start: number; automatic: number; why: "default" | "window" | "speed" | "chosen"; window: number | null; speed: number | null; keep: number; room: number | null }
export interface ActivityEvent {
  id: string; at: number; provider: string; kind: "request" | "toolcall" | "compaction" | "compaction_failed";
  model?: string; status?: number; ms?: number; before?: number; after?: number; compacted?: boolean;
  /** What the app needed it for, if it says so. ZCode does. */
  purpose?: "chat" | "helper" | "memory" | "page" | "title";
  usage?: { input: number; cached: number; output: number }; cost?: Price | null; error?: string; reason?: string; method?: string; archived?: number;
  parts?: Parts; start?: number; waited?: number;
  /** The most the model takes. */
  window?: number;
  /** How many tokens the provider counted for each one the gateway had estimated. The sizes given here are converted already. */
  rate?: number;
  /** Its chat was being shrunk at that moment. */
  shrinking?: boolean;
  /** Past the point where chats shrink, but a shrink would have cost more than it could save yet. */
  early?: boolean;
  /** Only where the first request after a shrink cost more than the chat in full: what those that followed saved, in dollars. */
  afresh?: { requests: number; saved: number; paidBack: number | null; over: boolean };
  /** Pictures and files that went out as text, because the model cannot take them. */
  read?: number;
  /** Auto picked the model. Says what was against those before it, or nothing when it was the first. */
  auto?: string;
}
/** A model that Auto can ask. `id` is "provider|model". */
export interface AutoModel { id: string; name: string; provider: string; model: string; billing: Billing; sees: boolean | null; main: boolean }
/** One step of a staircase. `against` is why it cannot answer now, `until` when it is asked again. */
export interface AutoStep { id: string; name: string; billing: Billing | null; against: string; until: number | null }
export interface AutoInfo {
  gateway: GatewayInfo; on: boolean; quick: AutoStep[]; work: AutoStep[]; models: AutoModel[];
  /** Since midnight. No dollars where nothing is paid per token. */
  used: Record<string, { requests: number; tokens: number; dollars: number | null }>;
  /** Dollars, or tokens for models that nothing is paid for. */
  limits: { total: number | null; models: Record<string, number> };
}
export interface Provider {
  id: string; name: string; apiType: string | null; models: string[]; baseUrl: string | null; viaGateway: boolean; hasKey: boolean; compaction: boolean;
  billing: Billing; usage: (Totals & { trend: Trend[] }) | null; last: { at: number; model?: string; status?: number; error?: string; reason?: string } | null; logo: { key: string; dark: boolean } | null;
  /** `shrink` is for the model used last, `starts` for each of them. */
  shrink: ShrinkPlan; starts: (ShrinkPlan & { model: string })[]; biggest: { at: number; after: number; parts: Parts; start?: number; window?: number; rate?: number } | null;
  /** For plans and own hardware: the public model each model's tokens are valued like. */
  worth: { model: string; picked: boolean; like: PublicModel | null }[];
}
/** A model with a public price, in dollars per million tokens. */
export interface PublicModel { id: string; name: string; input: number; reply: number }
/** A route of an app other than ZCode. */
export interface OtherRoute { id: string; name: string; app: string | null; baseUrl: string | null; billing: Billing; logo: Provider["logo"] }
export interface LastRequest { at: number; status?: number; error?: string }
export interface ConnectedApp {
  id: string; name: string; found: boolean; again: string; key?: string; plan?: string; why?: string; logo: Provider["logo"]; last: LastRequest | null;
  route: { on: boolean; partly?: boolean; ask: boolean; lost?: boolean; problem?: string; routes: { id: string; name: string; on: boolean; ask: boolean; upstream: string | null }[] } | null;
  tool: { added: boolean; current: boolean; problem?: string } | null;
}
export interface Link { id: string; name: string; baseUrl: string | null; address: string; last: LastRequest | null }
export interface AppsInfo { gateway: GatewayInfo; apps: ConnectedApp[]; links: Link[]; documents: boolean; tool: { name: string; command: string; args: string[] } }
export interface AppNotice { id: string; at: number; provider: string; kind: "quota" | "key" | "added" | "question" | "plan"; title: string; text: string; view: "providers" | "settings" | "documents" | "apps"; shown: boolean; hidden: boolean }
export interface GatewaySettings { autoSteps: { quick: string[]; work: string[] } | null; autoLimits: { total: number | null; models: Record<string, number> }; compactionEnabled: boolean; triggerTokens: number; preserveTokens: number; compressRate: number | "auto"; rememberChats: boolean; readPictures: boolean; shrinkDocuments: "ask" | "yes" | "no"; autoRoute: boolean; routeGlm: boolean; bypassProviders: string[]; modelStarts: Record<string, number>; providerStarts: Record<string, number>; priceAs: Record<string, string> }
export interface ReadFile { name: string; kind: string; unit: string; total: number; tokens: number; pages: { number: number; text: string; scanned: boolean; name?: string | null }[] }
/** One thing "Check for problems" looked at. A fix opens a page or is a change that can be made at once. */
export interface Finding { state: "ok" | "info" | "warn" | "bad"; title: string; text: string; fix?: { label: string; view?: string; method?: string; path?: string; body?: unknown } }
export interface Checkup { at: number; results: Finding[]; report: string }
export interface ShrunkChat { id: string; at?: number; provider?: string; model?: string; was?: number; now: number; first: string; messages: number; files: number }
export interface ShrunkPart { digest: string; quotes: string[]; files: string[]; touched: string[] }
export interface DocumentsInfo { gateway: GatewayInfo; available: boolean }
export interface TestResult { ok: boolean; status?: number; ms: number; message: string }

export async function api<T>(path: string, method = "GET", body?: unknown, tries = 5): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/${path}`, {
      method,
      headers: method === "GET" ? {} : { "content-type": "application/json", "x-scaledown-app": "1" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error("The gateway is not running.");
  }
  // A gateway that is handing over refuses changes; the next connection reaches the new one.
  if (response.status === 503 && tries > 0) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return api<T>(path, method, body, tries - 1);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message ?? "That did not work.");
  return data as T;
}

/** Has the gateway on this PC read a file. */
export async function readDocument(file: File): Promise<ReadFile> {
  if (file.size > 100 * 1024 * 1024) throw new Error("This file is larger than 100 MB.");
  const response = await fetch("/api/documents/read", { method: "POST", headers: { "x-scaledown-app": "1", "x-file-name": encodeURIComponent(file.name) }, body: file }).catch(() => { throw new Error("The gateway is not running."); });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message ?? "This file could not be read.");
  return data as ReadFile;
}

/** Loads a path and keeps it fresh while the window is visible. The last good data stays on screen. */
export function useLive<T>(path: string, every = 3000) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wanted = useRef(path);
  wanted.current = path;
  const reload = useCallback(async () => {
    try {
      const next = await api<T>(path);
      if (wanted.current === path) { setData(next); setError(null); }
    } catch (problem) {
      if (wanted.current === path) setError((problem as Error).message);
    }
  }, [path]);
  useEffect(() => {
    void reload();
    const timer = window.setInterval(() => { if (!document.hidden) void reload(); }, every);
    const wake = () => { if (!document.hidden) void reload(); };
    document.addEventListener("visibilitychange", wake);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", wake); };
  }, [reload, every]);
  return { data, error, reload };
}

/* ── the Windows app around the page, absent in a plain browser ─────────── */
interface WebView { postMessage(message: unknown): void; addEventListener(type: "message", listener: (event: MessageEvent) => void): void; removeEventListener(type: "message", listener: (event: MessageEvent) => void): void }
const webview = (window as unknown as { chrome?: { webview?: WebView } }).chrome?.webview;
export const isNative = Boolean(webview);
export const tellApp = (type: string, extra: Record<string, unknown> = {}) => webview?.postMessage({ type, ...extra });

let proof: Promise<string | null> | null = null;
/** Only the Windows app can prove to the gateway that it may show what is in shrunk chats. */
const chatsProof = () => (proof ??= new Promise((resolve) => {
  if (!webview) { resolve(null); return; }
  const listen = (event: MessageEvent) => { if (event.data?.type !== "chats") return; webview.removeEventListener("message", listen); resolve(event.data.token ?? null); };
  webview.addEventListener("message", listen);
  tellApp("chats");
}));
export async function readChats<T>(path = ""): Promise<T> {
  const token = await chatsProof();
  if (!token) throw new Error("Shrunk chats can only be read in the app itself. Open it from its icon beside the clock.");
  const response = await fetch(`/api/chats${path}`, { headers: { "x-scaledown-chats": token } }).catch(() => { throw new Error("The gateway is not running."); });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message ?? "That did not work.");
  return data as T;
}

export function useNative() {
  const [state, setState] = useState<{ autostart: boolean; version: string; update: { status: string; version: string | null; problem: string | null } } | null>(null);
  useEffect(() => {
    if (!webview) return;
    const listen = (event: MessageEvent) => { if (event.data?.type === "state") setState(event.data); };
    webview.addEventListener("message", listen);
    tellApp("hello");
    return () => webview.removeEventListener("message", listen);
  }, []);
  return state;
}

/* ── look, shared by the tray panel and the window ──────────────────────── */
export type ThemeChoice = "system" | "light" | "dark";
export type Palette = "sage" | "mono" | "ocean" | "pastel";
const read = <T extends string>(key: string, allowed: readonly T[], fallback: T) => {
  try { const value = localStorage.getItem(key) as T; return allowed.includes(value) ? value : fallback; } catch { return fallback; }
};
export function useLook() {
  const load = () => ({ theme: read<ThemeChoice>("sd.theme", ["system", "light", "dark"], "system"), palette: read<Palette>("sd.palette", ["sage", "mono", "ocean", "pastel"], "sage") });
  const [look, setLook] = useState(load);
  const [systemDark, setSystemDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const onMedia = () => setSystemDark(media.matches);
    const onStorage = () => setLook(load());
    media.addEventListener("change", onMedia);
    window.addEventListener("storage", onStorage);
    return () => { media.removeEventListener("change", onMedia); window.removeEventListener("storage", onStorage); };
  }, []);
  const dark = look.theme === "dark" || (look.theme === "system" && systemDark);
  useEffect(() => { tellApp("theme", { dark }); }, [dark]);
  const change = (next: Partial<typeof look>) => {
    const merged = { ...look, ...next };
    setLook(merged);
    try { localStorage.setItem("sd.theme", merged.theme); localStorage.setItem("sd.palette", merged.palette); } catch { /* private window */ }
  };
  return { ...look, dark, change };
}

/* ── wording ────────────────────────────────────────────────────────────── */
export const num = (n: number) => Math.round(n).toLocaleString("en-US");
export const compact = (n: number) => {
  const a = Math.abs(n);
  if (a < 10000) return num(n);
  const [size, unit] = a >= 999.5e6 ? [1e9, "B"] : a >= 999.5e3 ? [1e6, "M"] : [1e3, "K"];
  return `${(n / size).toFixed(a / size < 10 ? 1 : 0).replace(/\.0$/, "")}${unit}`;
};
/** Money over a period, always in dollars, so that amounts can be compared at a glance. */
export const usd = (n: number) => (n > 0 && n < 0.005 ? "under $0.01" : n.toLocaleString("en-US", { style: "currency", currency: "USD", signDisplay: "negative", maximumFractionDigits: Math.abs(n) >= 1000 ? 0 : 2 }));
/** The price of a million tokens. Some are a fraction of a cent. */
export const price = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
/** What single requests cost. Amounts shown together are all in cents, or all in dollars once one of them is a dollar. */
export const inOneUnit = (...amounts: number[]) => {
  const dollars = Math.max(...amounts) >= 0.995;
  return (n: number) => (dollars ? usd(n) : n > 0 && n < 0.0001 ? "under 0.01¢" : `${Number((n * 100).toPrecision(2))}¢`);
};
export const pct = (n: number) => `${Math.round(n * 100)}%`;
export const seconds = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`);
export const ago = (at: number) => {
  const s = Math.max(0, (Date.now() - at) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
};
/** The tokens shrinking took off a request. One that was refused or stopped saved nothing. */
export const savedIn = (e: ActivityEvent) => (e.error || (e.status ?? 0) >= 400 ? 0 : (e.before ?? 0) - (e.after ?? 0));
export const isProblem = (e: ActivityEvent) => e.kind === "compaction_failed" || (e.error !== undefined && e.error !== "cancelled") || (e.status ?? 0) >= 400;
