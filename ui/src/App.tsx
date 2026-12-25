import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Activity as ActivityIcon, AppWindow, Check, CircleAlert, FileText, FolderOpen, Info, LayoutGrid, Moon, Pencil, Plug, Plus, RotateCw, Search, Settings as SettingsIcon, Shuffle, Sun, TriangleAlert, X, type LucideIcon } from "lucide-react";
import { TokenChart, UsageHeat } from "./charts";
import { AppsView } from "./apps";
import { AutoView } from "./auto";
import { ShrunkChats } from "./chats";
import { CheckCard } from "./checkup";
import { DocumentsView } from "./documents";
import { SavingsCard } from "./savings";
import { Welcome } from "./welcome";
import { BACK, Count, EXPO, Field, Gauge, Land, MiniRing, PillTabs, RiseTitle, Row, Segmented, SetCard, Switch } from "./corbel";
import { ActivityPreview, CachePreview, HoverCard, ProviderPreview, RequestsPreview, SavedPreview, ShrunkPreview, SpendPreview } from "./preview";
import { ago, api, compact, isNative, isProblem, moneyOf, num, pct, price, savedIn, seconds, tellApp, usd, useLive, useLook, useNative, type ActivityEvent, type AppNotice, type GatewayInfo, type GatewaySettings, type OtherRoute, type Overview, type Palette, type Provider, type PublicModel, type Range, type TestResult, type ThemeChoice, type Totals } from "./api";

type View = "overview" | "activity" | "apps" | "providers" | "auto" | "documents" | "settings";
const VIEWS: { id: View; label: string; icon: LucideIcon }[] = [
  { id: "overview", label: "Overview", icon: LayoutGrid },
  { id: "activity", label: "Activity", icon: ActivityIcon },
  { id: "apps", label: "Apps", icon: AppWindow },
  { id: "providers", label: "Providers", icon: Plug },
  { id: "auto", label: "Auto", icon: Shuffle },
  { id: "documents", label: "Documents", icon: FileText },
  { id: "settings", label: "Settings", icon: SettingsIcon },
];
const viewFromHash = (): View => VIEWS.find((v) => location.hash === `#/${v.id}`)?.id ?? "overview";
type Toast = (text: string, bad?: boolean) => void;
const RANGES: { id: Range; label: string }[] = [{ id: "24h", label: "24 hours" }, { id: "7d", label: "7 days" }, { id: "30d", label: "30 days" }];

const Notice = ({ icon: Icon = Info, children, action }: { icon?: LucideIcon; children: ReactNode; action?: ReactNode }) => (
  <div className="cb-pane flex flex-wrap items-center gap-3 px-5 py-3.5 text-[13.5px]" role="status"><Icon size={17} className={`flex-none ${Icon === Check ? "text-[var(--cb-up)]" : "text-[var(--cb-warn)]"}`} aria-hidden="true" /><span className="min-w-0 flex-1 basis-[240px]">{children}</span>{action}</div>
);

/** Everything that names a provider also shows its logo, taken from the ZCode on this PC. */
type Known = Pick<Provider, "id" | "name" | "logo"> & Partial<Provider>;
export const Providers = createContext<{ list: Known[]; dark: boolean }>({ list: [], dark: false });
export function Logo({ id, size = 28, ...given }: { id: string; size?: number; name?: string; logo?: Provider["logo"] }) {
  const { list, dark } = useContext(Providers);
  const [broken, setBroken] = useState<string | null>(null);
  const provider = given.name ? (given as Known) : list.find((p) => p.id === id);
  const source = provider?.logo ? `/api/logo/${provider.logo.key}${dark && provider.logo.dark ? "-dark" : ""}` : null;
  const box = { width: size, height: size, borderRadius: size * 0.28 };
  if (source && broken !== source) return <img src={source} alt="" className="flex-none object-cover shadow-[inset_0_0_0_1px_var(--cb-line)]" style={box} onError={() => setBroken(source)} />;
  return <span aria-hidden="true" className="cb-muted grid flex-none place-items-center bg-[var(--cb-well)] font-semibold" style={{ ...box, fontSize: size * 0.45 }}>{(provider?.name ?? id).trim().charAt(0).toUpperCase()}</span>;
}

/* ── Overview ───────────────────────────────────────────────────────────── */
function Tile({ i, tone, label, preview, value, format, foot, children }: { i: number; tone: string; label: string; preview: ReactNode; value: number | null; format: (n: number) => string; foot: ReactNode; children?: ReactNode }) {
  return (
    <HoverCard content={preview}>
    <motion.article tabIndex={0} className={`cb-tile cb-peek ${tone} grid min-w-0 cursor-default content-between gap-3 px-5 pb-4 pt-[18px]`} initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.6, ease: BACK, delay: 0.1 + i * 0.07 }}>
      <h2 className="cb-muted flex items-center gap-1.5 text-[12.5px] font-semibold">{label}</h2>
      <div className="flex items-end justify-between gap-3">
        <p className="whitespace-nowrap text-[28px] font-semibold leading-[1.1] tracking-[-0.025em]" style={{ fontVariantNumeric: "proportional-nums" }}>{value === null ? "—" : <Count value={value} format={format} duration={0.9} />}</p>
        {children}
      </div>
      <p className="cb-muted border-t border-[var(--cb-line)] pt-2.5 text-[12.5px]">{foot}</p>
    </motion.article>
    </HoverCard>
  );
}

const savedMoney = (v: Totals) => { const money = moneyOf(v); return money && v.saved > 0 ? ` · ${usd(money.saved)}${money.listed ? " at list price" : ""}` : ""; };

function OverviewView({ range, setRange, data, names, go }: { range: Range; setRange: (r: Range) => void; data: Overview | null; names: Record<string, string>; go: (v: View) => void }) {
  if (!data) return <div className="cb-pane h-[420px] animate-pulse" aria-label="Loading" />;
  const { totals: t, previous: p } = data;
  const label = RANGES.find((r) => r.id === data.range)!.label;
  const change = (now: number, then: number) => (then ? `${now >= then ? "Up" : "Down"} ${pct(Math.abs(now - then) / then)} on the previous ${label}` : `In the last ${label}`);
  const providers = Object.entries(data.providers).sort((a, b) => b[1].before - a[1].before);
  const top = Math.max(1, ...providers.map(([, v]) => v.before));
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <Segmented tabs label="Period" items={RANGES} value={range} onChange={setRange} />
        <p className="cb-faint text-[12.5px]"><b className="font-semibold text-[var(--cb-text)]">{compact(data.lifetime.saved)}</b> tokens saved since {new Date(data.since).toLocaleDateString("en-US", { month: "long", day: "numeric" })}</p>
      </div>
      {!data.gateway.scaledownKeyConfigured && <Notice icon={TriangleAlert} action={<button type="button" className="cb-btn cb-btn-sm" onClick={() => go("settings")}>Add key</button>}>There is no ScaleDown key yet, so long chats are sent in full.</Notice>}
      {data.gateway.scaledownKeyConfigured && !data.gateway.compactionEnabled && <Notice action={<button type="button" className="cb-btn cb-btn-sm" onClick={() => go("settings")}>Open settings</button>}>Shrinking long chats is turned off, so nothing is being saved.</Notice>}
      <div className={`@container transition-opacity ${data.range !== range ? "opacity-60" : ""}`}>
        <div className="grid grid-cols-12 gap-4">
          <section aria-label="Key figures" className="col-span-12 grid grid-cols-1 gap-4 @[460px]:grid-cols-2 @[860px]:grid-cols-4">
            <Tile i={0} tone="cb-ocean" label="Input tokens saved" preview={<SavedPreview data={data} names={names} />} value={t.saved} format={compact} foot={t.saved || p.saved ? change(t.saved, p.saved) : "Starts once a chat grows long"} />
            <Tile i={1} tone="cb-sky" label="Requests" preview={<RequestsPreview data={data} />} value={t.requests} format={num} foot={t.errors ? `${num(t.errors)} did not succeed` : change(t.requests, p.requests)} />
            <Tile i={2} tone="cb-mint" label="Prompt cache hits" preview={<CachePreview data={data} names={names} />} value={t.cacheRate} format={pct} foot={t.metered ? `Reported on ${num(t.metered)} requests` : "No usage reported yet"}>{t.cacheRate !== null && <MiniRing share={t.cacheRate} delay={0.3} />}</Tile>
            <Tile i={3} tone="cb-lemon" label="Chats shrunk" preview={<ShrunkPreview data={data} />} value={t.compactions} format={num} foot={t.failures ? `${num(t.failures)} ${t.failures === 1 ? "attempt" : "attempts"} fell back to full history` : `Used by ${num(t.compacted)} requests`} />
          </section>
          <Land i={1} className="cb-ocean col-span-12 flex flex-col @[1000px]:col-span-4" label="Share saved">
            <HoverCard side="right" content={<SpendPreview data={data} names={names} />}><div tabIndex={0} className="cb-peek flex flex-1 cursor-default flex-col rounded-[22px] p-5">
            <h2 className="mb-3.5 flex min-h-8 items-center text-[15px] font-semibold">Share saved</h2>
            <Gauge score={Math.round(t.percentSaved * 100)} label="of input tokens" />
            <div className="mt-auto grid gap-1 pt-5">
              <h3 className="text-sm font-semibold">{t.saved ? `${compact(t.before)} became ${compact(t.after)}` : "Nothing to shrink yet"}</h3>
              <p className="cb-muted text-[12.5px]">{t.saved ? "Recent messages always go through word for word." : "Short chats go through untouched, which keeps the providers' caches working."}</p>
            </div>
            </div></HoverCard>
          </Land>
          <Land i={2} className="cb-pane col-span-12 p-5 @[1000px]:col-span-8" label="Input tokens"><TokenChart data={data} /></Land>
          <Land i={3} className="cb-pane col-span-12 p-5 @[1000px]:col-span-7" label="When you use it"><UsageHeat heat={data.heat} /></Land>
          <Land i={4} className="cb-pane col-span-12 p-5 @[1000px]:col-span-5" label="Savings leaderboard"><SavingsCard data={data} names={names} period={`Last ${label}`} /></Land>
          <Land i={5} className="cb-pane col-span-12 p-5" label="By provider">
            <header className="mb-3 flex min-h-8 items-center"><h2 className="text-[15px] font-semibold">By provider</h2><button type="button" onClick={() => go("providers")} className="cb-muted ml-auto text-[12.5px] font-semibold underline decoration-[var(--cb-line-2)] underline-offset-[3px]">Manage</button></header>
            {providers.length === 0 && <p className="cb-faint py-8 text-center text-[13px]">No requests in this period yet.</p>}
            <ul className="m-0 grid list-none gap-1.5 p-0">
              {providers.map(([id, v]) => (
                <li key={id}><HoverCard side="top" content={<ProviderPreview id={id} name={names[id] ?? id} usage={v} unit={data.unit} billing={v.billing} period={`Last ${label}`} />}><div tabIndex={0} className="cb-peek-row -mx-2 grid cursor-default gap-1.5 rounded-xl px-2 py-1">
                  <div className="flex items-center justify-between gap-3 text-[13px]"><span className="flex min-w-0 items-center gap-2"><Logo id={id} size={20} /><b className="truncate font-semibold">{names[id] ?? id}</b></span><span className="cb-faint whitespace-nowrap text-xs">{num(v.requests)} requests · {compact(v.after)} sent · {compact(v.saved)} saved{savedMoney(v)}</span></div>
                  <div className="flex h-2.5 gap-[2px]" aria-hidden="true">
                    <motion.span className="rounded-l-[2px] rounded-r-[4px]" style={{ background: "var(--sd-sent)" }} initial={{ width: 0 }} animate={{ width: `${(v.after / top) * 100}%` }} transition={{ duration: 0.9, ease: EXPO }} />
                    {v.saved > 0 && <motion.span className="rounded-r-[4px]" style={{ background: "var(--sd-saved)" }} initial={{ width: 0 }} animate={{ width: `${(v.saved / top) * 100}%` }} transition={{ duration: 0.9, ease: EXPO }} />}
                  </div>
                </div></HoverCard></li>
              ))}
            </ul>
          </Land>
        </div>
      </div>
    </div>
  );
}

/* ── Activity ───────────────────────────────────────────────────────────── */
export const eventText = (e: ActivityEvent) => {
  if (e.kind === "compaction") return `Shrunk about ${compact(e.archived ?? 0)} tokens of older history`;
  if (e.kind === "compaction_failed") return "Could not shrink a chat, so it was sent in full";
  if (e.kind === "toolcall") return "Tool call answered by ScaleDown";
  if (e.error === "cancelled") return "Stopped before it finished";
  if (e.error) return "The provider could not be reached";
  if ((e.status ?? 0) >= 400) return e.status === 429 ? "Provider limit reached (429)" : e.status === 401 ? "Provider rejected the key (401)" : `Provider returned an error (${e.status})`;
  return e.read ? `Answered, with ${e.read === 1 ? "a picture or file" : `${e.read} pictures or files`} sent as text` : "Answered";
};
/** Requests beside the chat itself. */
const PURPOSES: Partial<Record<NonNullable<ActivityEvent["purpose"]>, string>> = { helper: "For a helper agent", memory: "For ZCode's memory", page: "To read a web page", title: "For the chat's title" };
const purposeOf = (e: ActivityEvent) => [(e.purpose && PURPOSES[e.purpose]) || "", e.auto === undefined ? "" : e.auto ? `Picked by Auto: ${e.auto}` : "Picked by Auto"].filter(Boolean).join(". ");
type Tab = "all" | "saved" | "problems" | "chats";
function ActivityView({ names, others, toast }: { names: Record<string, string>; others: OtherRoute[]; toast: Toast }) {
  const { data, error } = useLive<{ events: ActivityEvent[] }>("activity");
  const [tab, setTab] = useState<Tab>("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(60);
  const events = data?.events ?? [];
  const is = { all: () => true, saved: (e: ActivityEvent) => savedIn(e) > 0 || e.kind === "compaction", problems: isProblem, chats: () => false };
  const text = query.trim().toLowerCase();
  const shown = events.filter((e) => is[tab](e) && (!text || `${names[e.provider] ?? ""} ${e.provider} ${e.model ?? ""} ${purposeOf(e)}`.toLowerCase().includes(text)));
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2.5">
        <Segmented label="Show" items={[{ id: "all", label: "All" }, { id: "saved", label: "Saved tokens" }, { id: "problems", label: "Problems" }, { id: "chats", label: "Shrunk chats" }]} value={tab} onChange={setTab} counts={{ all: events.length, saved: events.filter(is.saved).length, problems: events.filter(isProblem).length }} />
        {tab !== "chats" && <label className="relative ml-auto w-[240px] max-sm:w-full"><Search size={16} className="cb-faint absolute left-3.5 top-3" aria-hidden="true" /><span className="sr-only">Search by provider, model or purpose</span><input className="cb-input" style={{ paddingLeft: 38 }} placeholder="Provider, model or purpose" value={query} onChange={(e) => setQuery(e.target.value)} /></label>}
      </div>
      {tab === "chats" ? <ShrunkChats names={names} toast={toast} /> : <>
      <div className="cb-pane cb-scroll overflow-x-auto">
        <table className="min-w-[720px] text-left text-[13px]">
          <thead className="cb-faint text-xs"><tr>{["When", "Provider", "What happened", "Input", "Cached", "Time"].map((h, i) => <th key={h} className={`px-3 py-3 font-semibold first:pl-5 last:pr-5 ${i > 2 ? "text-right" : ""}`}>{h}</th>)}</tr></thead>
          <tbody>
            {shown.slice(0, limit).map((e, index) => {
              const bad = isProblem(e);
              const saved = savedIn(e);
              const row = (
                <tr key={e.id} className="cb-row border-t border-[var(--cb-line)] focus-visible:outline-offset-[-2px]" tabIndex={index ? -1 : 0}
                  onKeyDown={(event) => { const next = event.key === "ArrowDown" ? event.currentTarget.nextElementSibling : event.key === "ArrowUp" ? event.currentTarget.previousElementSibling : null; if (next) { event.preventDefault(); (next as HTMLElement).focus(); } }}>
                  <td className="cb-muted whitespace-nowrap px-3 py-2.5 pl-5" title={new Date(e.at).toLocaleString()}>{ago(e.at)}</td>
                  <td className="px-3"><span className="flex items-center gap-2.5"><Logo id={e.provider} /><span className="min-w-0"><b className="block font-semibold">{names[e.provider] ?? e.provider}</b><span className="cb-faint text-xs">{e.model}{others.length > 0 && !others.some((o) => o.id === e.provider) && `${e.model ? ", " : ""}in ZCode`}</span></span></span></td>
                  <td className="px-3"><span className="inline-flex items-center gap-2">{bad ? <CircleAlert size={15} className="flex-none text-[var(--cb-down)]" aria-label="Problem" /> : e.error === "cancelled" ? <CircleAlert size={15} className="flex-none text-[var(--cb-warn)]" aria-hidden="true" /> : <Check size={15} className="flex-none text-[var(--cb-up)]" aria-hidden="true" />}<span>{eventText(e)}{purposeOf(e) && <span className="cb-faint block text-xs">{purposeOf(e)}</span>}{e.reason && <span className="cb-faint block max-w-[420px] text-xs">{e.reason}</span>}</span></span></td>
                  <td className="whitespace-nowrap px-3 text-right">{e.after ? <>{compact(e.after)}{saved > 0 && " "}{saved > 0 && <span className="cb-delta ml-1" style={{ paddingLeft: 7 }}>{pct(saved / e.before!)} saved</span>}</> : "—"}</td>
                  <td className="px-3 text-right">{e.usage ? pct(e.usage.cached / e.usage.input) : "—"}</td>
                  <td className="cb-muted whitespace-nowrap px-3 pr-5 text-right">{e.ms === undefined ? "—" : seconds(e.ms)}</td>
                </tr>
              );
              return e.usage || (e.before ?? 0) > 0 ? <HoverCard key={e.id} align="center" openDelay={450} content={<ActivityPreview event={e} name={names[e.provider] ?? e.provider} />}>{row}</HoverCard> : row;
            })}
          </tbody>
        </table>
        {shown.length === 0 && <p className="cb-faint px-5 py-14 text-center text-[13.5px]">{!data ? error ?? "Loading…" : events.length ? "Nothing matches that filter." : "Nothing yet. Send a message in a connected app and it will show up here."}</p>}
        {shown.length > limit && <div className="border-t border-[var(--cb-line)] p-3 text-center"><button type="button" className="cb-btn cb-btn-sm" onClick={() => setLimit(limit + 100)}>Show more</button></div>}
      </div>
      <p className="cb-faint text-[12.5px]">The last 500 events are listed. Sizes, model names, timings and providers' error messages are kept here, never what was said.</p>
      </>}
    </div>
  );
}

/* ── Providers ──────────────────────────────────────────────────────────── */
const API_LABEL: Record<string, string> = { "openai-chat-completions": "OpenAI chat", "openai-responses": "OpenAI responses", "anthropic-messages": "Anthropic messages" };

function ProviderCard({ p, i, problem, reload, onEdit, toast }: { p: Provider; i: number; problem?: AppNotice; reload: () => void; onEdit: () => void; toast: Toast }) {
  const [busy, setBusy] = useState(false);
  const [model, setModel] = useState((p.id === "openai" && p.models.find((m) => /luna/.test(m))) || (p.models[0] ?? ""));
  const [result, setResult] = useState<TestResult | null>(null);
  const act = async (work: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try { await work(); if (done) toast(done); } catch (error) { toast((error as Error).message, true); }
    setBusy(false);
    reload();
  };
  const setShrink = async (on: boolean) => {
    const { settings } = await api<{ settings: GatewaySettings }>("settings");
    await api("settings", "PUT", { bypassProviders: on ? settings.bypassProviders.filter((id) => id !== p.id) : [...settings.bypassProviders, p.id] });
  };
  const setStart = async (model: string, start: number | null) => {
    const { settings } = await api<{ settings: GatewaySettings }>("settings");
    const { [`${p.id}|${model}`]: _old, ...others } = settings.modelStarts;
    // Older versions had one start point for all models of a provider. "Automatic" has to undo that too.
    const { [p.id]: _all, ...providerStarts } = settings.providerStarts;
    await api("settings", "PUT", start === null ? { modelStarts: others, providerStarts } : { modelStarts: { ...others, [`${p.id}|${model}`]: start } });
  };
  const setPrice = async (model: string, id: string | null) => {
    const { settings } = await api<{ settings: GatewaySettings }>("settings");
    const { [`${p.id}|${model}`]: _old, ...others } = settings.priceAs;
    await api("settings", "PUT", { priceAs: id === null ? others : { ...others, [`${p.id}|${model}`]: id } });
  };
  const failing = p.last && (p.last.error ? p.last.error !== "cancelled" : (p.last.status ?? 0) >= 400);
  const stopped = p.last?.error === "cancelled";
  return (
    <Land i={i} className="cb-pane flex flex-col gap-4 p-5" label={p.name}>
      <header className="flex items-start gap-3">
        <HoverCard content={<ProviderPreview id={p.id} name={p.name} usage={p.usage} unit="day" billing={p.billing} period="Last 30 days" />}><div tabIndex={0} className="cb-peek-row -m-1.5 flex min-w-0 flex-1 cursor-default items-start gap-3 rounded-2xl p-1.5">
        <Logo id={p.id} size={40} />
        <div className="min-w-0 flex-1"><h2 className="truncate text-[17px] font-semibold tracking-[-0.01em]">{p.name}</h2><p className="cb-faint truncate text-[12.5px]" title={p.baseUrl ?? ""}>{p.baseUrl ?? "Built-in address"}</p></div>
        </div></HoverCard>
        <button type="button" className="cb-btn cb-btn-sm" onClick={onEdit}><Pencil size={14} aria-hidden="true" />Edit<span className="sr-only"> {p.name}</span></button>
      </header>
      <p className="cb-muted flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px]">
        <span>{API_LABEL[p.apiType ?? ""] ?? "Built-in"}</span><span>·</span><span>{p.models.length} {p.models.length === 1 ? "model" : "models"}</span><span>·</span>
        {p.last ? <span className="inline-flex items-center gap-1">{failing || stopped ? <CircleAlert size={13} className={failing ? "text-[var(--cb-down)]" : "text-[var(--cb-warn)]"} aria-hidden="true" /> : <Check size={13} className="text-[var(--cb-up)]" aria-hidden="true" />}{failing ? "Last request failed" : stopped ? "Last request was stopped by ZCode" : "Last request worked"} {ago(p.last.at)}</span> : <span>Not used yet</span>}
      </p>
      {problem ? <p className="flex items-start gap-2 rounded-[14px] bg-[var(--cb-well)] px-3 py-2.5 text-[12.5px]"><TriangleAlert size={15} className="mt-px flex-none text-[var(--cb-warn)]" aria-hidden="true" /><span className="min-w-0 break-words"><b className="font-semibold">{problem.kind === "key" ? "API key rejected." : "Quota used up."}</b> {problem.text}</span></p>
        : failing && p.last?.reason && <p className="cb-faint break-words text-[12.5px]">{p.last.reason}</p>}
      <Row title="Use the gateway" desc={p.viaGateway ? "Requests pass through this PC first" : "ZCode talks to this provider directly"}><Switch label={`Use the gateway for ${p.name}`} on={p.viaGateway} busy={busy} onChange={(on) => { void act(() => api(`providers/${encodeURIComponent(p.id)}/route`, "PUT", { on }), "Saved. If ZCode does not follow, restart it."); }} /></Row>
      <Row title="Shrink long chats" desc={p.compaction ? "Older tool output goes to ScaleDown" : "Nothing from this provider goes to ScaleDown"}><Switch label={`Shrink long chats for ${p.name}`} on={p.compaction} busy={busy} onChange={(on) => { void act(() => setShrink(on)); }} /></Row>
      {p.viaGateway && p.compaction && p.starts.length > 0 && <StartPoint p={p} busy={busy} onSet={(at, start) => act(() => setStart(at, start), start === null ? "Automatic again" : "Saved")} />}
      {p.viaGateway && p.worth.length > 0 && <ListPrice p={p} busy={busy} onSet={(at, id) => act(() => setPrice(at, id), id === null ? "Automatic again" : "Saved")} />}
      <div className="mt-auto grid gap-2 border-t border-[var(--cb-line)] pt-4">
        <div className="flex gap-2">
          <select aria-label={`Model to test on ${p.name}`} className="cb-input min-w-0 flex-1" style={{ height: 34, fontSize: 12.5 }} value={model} onChange={(e) => { setModel(e.target.value); setResult(null); }}>{p.models.map((m) => <option key={m}>{m}</option>)}</select>
          <button type="button" className="cb-btn cb-btn-sm" disabled={busy || !p.viaGateway || !model} onClick={() => { setResult(null); void act(async () => setResult(await api<TestResult>(`providers/${encodeURIComponent(p.id)}/test`, "POST", { model }))); }}>{busy ? "Working…" : "Send test"}</button>
        </div>
        {result && <p className="flex items-start gap-1.5 text-[12.5px]" role="status">{result.ok ? <Check size={15} className="mt-px flex-none text-[var(--cb-up)]" aria-hidden="true" /> : <CircleAlert size={15} className="mt-px flex-none text-[var(--cb-down)]" aria-hidden="true" />}<span className="min-w-0 break-words">{result.ok ? `Replied in ${seconds(result.ms)}` : `${result.status ? `Error ${result.status}. ` : ""}${result.message}`}</span></p>}
      </div>
    </Land>
  );
}

const WHY: Record<Provider["shrink"]["why"], (plan: Provider["shrink"]) => string> = {
  default: () => "Automatic: the usual point from Settings",
  window: (plan) => `Automatic: the model takes ${compact(plan.window ?? 0)} tokens at most`,
  speed: (plan) => `Automatic: it reads about ${num(plan.speed ?? 0)} tokens a second, so longer chats take minutes`,
  chosen: (plan) => `Set by you. Automatic would be ${compact(plan.automatic)}`,
};
/** Where chats start to shrink, for each model. Worked out by itself; the slider is only there to overrule it. */
function StartPoint({ p, busy, onSet }: { p: Provider; busy: boolean; onSet: (model: string, start: number | null) => Promise<void> }) {
  const [picked, setPicked] = useState<string | null>(null);
  const shrink = p.starts.find((one) => one.model === (picked ?? p.last?.model)) ?? p.starts[0];
  const [low, high] = [Math.min(...p.starts.map((one) => one.start)), Math.max(...p.starts.map((one) => one.start))];
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<number | null>(null);
  const value = draft ?? shrink.start;
  const max = Math.max(60000, Math.min(400000, Math.floor((shrink.room ?? Infinity) * 0.8 / 5000) * 5000));
  // Several key presses in a row become one save, and none is lost while an earlier one is being saved.
  const timer = useRef(0);
  const commit = (wait: number) => {
    window.clearTimeout(timer.current);
    if (draft !== null) timer.current = window.setTimeout(() => latest.current(), wait);
  };
  const latest = useRef(() => {});
  latest.current = () => {
    if (busy) return commit(300);
    if (draft !== null && draft !== shrink.start) void onSet(shrink.model, draft).then(() => setDraft((now) => (now === draft ? null : now)));
  };
  return (
    <div className="grid gap-2">
      <Row title={low === high || open ? `Starts at ${compact(value)} tokens` : `Starts at ${compact(low)} to ${compact(high)} tokens`} desc={low === high || open ? WHY[shrink.why](shrink) : `Depends on the model. ${shrink.model}: ${compact(shrink.start)}`}><button type="button" className="cb-btn cb-btn-sm" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Done" : "Change"}<span className="sr-only"> the start point for {p.name}</span></button></Row>
      {open && p.starts.length > 1 && <select aria-label={`Model of ${p.name} to set the start point for`} className="cb-input" style={{ height: 34, fontSize: 12.5 }} value={shrink.model} onChange={(e) => { latest.current(); window.clearTimeout(timer.current); setDraft(null); setPicked(e.target.value); }}>
        {p.starts.map((one) => <option key={one.model} value={one.model}>{one.model} · {compact(one.start)}{one.why === "chosen" ? " (set by you)" : ""}</option>)}
      </select>}
      {open && <div className="flex items-center gap-3">
        <input type="range" className="cb-range min-w-0 flex-1" aria-label={`Start shrinking ${shrink.model} at`} aria-valuetext={`${num(value)} tokens`} min={20000} max={max} step={5000} value={Math.min(value, max)} onChange={(e) => setDraft(Number(e.target.value))} onPointerUp={() => commit(0)} onKeyUp={() => commit(600)} onBlur={() => commit(0)} />
        <button type="button" className="cb-btn cb-btn-sm" disabled={busy || shrink.why !== "chosen"} onClick={() => { window.clearTimeout(timer.current); setDraft(null); void onSet(shrink.model, null); }}>Automatic</button>
      </div>}
    </div>
  );
}

/** A plan and a machine of one's own have no price per token. This is the public model whose price says what they save. */
function ListPrice({ p, busy, onSet }: { p: Provider; busy: boolean; onSet: (model: string, id: string | null) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [model, setModel] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [hint, setHint] = useState("");
  const [models, setModels] = useState<PublicModel[]>([]);
  const list = useId();
  const one = p.worth.find((item) => item.model === (model ?? p.last?.model)) ?? p.worth[0]!;
  const show = () => { setOpen(!open); setText(""); if (!models.length) void api<{ models: PublicModel[] }>("prices").then((found) => setModels(found.models), () => {}); };
  const type = (value: string) => {
    const found = models.find((item) => item.name === value || item.id === value);
    setText(found ? "" : value);
    setHint("");
    if (found) void onSet(one.model, found.id);
  };
  /** Enter also takes a name or id in another spelling, or a part of one that fits a single model. */
  const pick = () => {
    const wanted = plainName(text);
    if (!wanted) return;
    const same = models.filter(({ id, name }) => [name, id, id.split("/").at(-1)!].some((known) => plainName(known) === wanted));
    const found = same.length ? same : models.filter(({ id, name }) => `${plainName(id)}|${plainName(name)}`.includes(wanted));
    if (found.length === 1) type(found[0]!.id);
    else setHint(found.length ? `${found.length} models fit. Pick one from the list` : "No public model fits");
  };
  return (
    <div className="grid gap-2">
      <Row title={one.like ? `Valued like ${one.like.name}` : `No public price for ${one.model}`} desc={one.like ? `${price(one.like.input)} per million input tokens and ${price(one.like.reply)} for replies. You pay nothing per token` : "Pick a similar model to see savings in dollars too"}><button type="button" className="cb-btn cb-btn-sm" aria-expanded={open} onClick={show}>{open ? "Done" : one.like ? "Change" : "Pick"}<span className="sr-only"> the model {p.name} is valued like</span></button></Row>
      {open && p.worth.length > 1 && <select aria-label={`Model of ${p.name} to value`} className="cb-input" style={{ height: 34, fontSize: 12.5 }} value={one.model} onChange={(e) => { setText(""); setModel(e.target.value); }}>
        {p.worth.map((item) => <option key={item.model} value={item.model}>{item.model} · {item.like?.name ?? "no public price"}</option>)}
      </select>}
      {open && <div className="flex items-center gap-2">
        <input className="cb-input min-w-0 flex-1" style={{ height: 34, fontSize: 12.5 }} list={list} aria-label={`Value ${one.model} like`} placeholder="Search a public model" value={text} disabled={busy} onChange={(e) => type(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") pick(); }} />
        <datalist id={list}>{models.map((item) => <option key={item.id} value={item.name}>{`${price(item.input)} in, ${price(item.reply)} out`}</option>)}</datalist>
        <button type="button" className="cb-btn cb-btn-sm" disabled={busy || !one.picked} onClick={() => void onSet(one.model, null)}>Automatic</button>
      </div>}
      {open && hint && <p role="status" className="cb-faint text-xs">{hint}</p>}
    </div>
  );
}
const plainName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function ProviderSheet({ provider, onClose, onSaved, toast }: { provider: Provider | null; onClose: () => void; onSaved: () => void; toast: Toast }) {
  const [form, setForm] = useState({ providerName: provider?.name ?? "", apiType: provider?.apiType ?? "openai-chat-completions", baseUrl: provider?.baseUrl ?? "", apiKey: "", modelIds: provider?.models.join("\n") ?? "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  useEffect(() => { const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); }; window.addEventListener("keydown", key); return () => window.removeEventListener("keydown", key); }, [onClose]);
  const save = async () => {
    setBusy(true); setError(null);
    const modelIds = form.modelIds.split(/[\n,]/).map((m) => m.trim()).filter(Boolean);
    try {
      const saved = provider
        ? await api<{ note: string | null }>(`providers/${encodeURIComponent(provider.id)}`, "PUT", { modelIds: modelIds.join() === provider.models.join() ? undefined : modelIds, apiKey: form.apiKey || undefined, baseUrl: form.baseUrl && form.baseUrl !== provider.baseUrl ? form.baseUrl : undefined })
        : await api<{ note: string | null }>("providers", "POST", { ...form, modelIds });
      toast(saved.note ? `Saved, but ${saved.note.replace("skipped: ", "not routed: ")}.` : "Saved. If ZCode does not show it, restart it.");
      onSaved(); onClose();
    } catch (problem) { setError((problem as Error).message); setBusy(false); }
  };
  return (
    <motion.div className="fixed inset-0 z-50 flex justify-end bg-black/30 p-3" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <motion.form role="dialog" aria-modal="true" aria-label={provider ? `Edit ${provider.name}` : "Add provider"} onSubmit={(e) => { e.preventDefault(); void save(); }}
        className="cb-float cb-scroll flex w-full max-w-[440px] flex-col gap-4 overflow-y-auto rounded-[22px] p-6" initial={{ x: 40 }} animate={{ x: 0 }} exit={{ x: 40 }} transition={{ duration: 0.4, ease: EXPO }}>
        <header className="flex items-center justify-between"><h2 className="text-[19px] font-semibold">{provider ? `Edit ${provider.name}` : "Add provider"}</h2><button type="button" className="cb-btn cb-btn-ghost cb-btn-sm" aria-label="Close" onClick={onClose}><X size={16} /></button></header>
        {!provider && <Field label="Name"><input autoFocus className="cb-input" value={form.providerName} onChange={set("providerName")} placeholder="My provider" required /></Field>}
        {!provider && <Field label="API type" hint="Most providers offer OpenAI chat."><select className="cb-input" value={form.apiType} onChange={set("apiType")}>{Object.entries(API_LABEL).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></Field>}
        <Field label="Address"><input className="cb-input" value={form.baseUrl} onChange={set("baseUrl")} placeholder="https://api.example.com/v1" required={!provider} spellCheck={false} /></Field>
        <Field label="API key" hint={provider ? "Leave empty to keep the current key." : "Saved in ZCode's own settings on this PC."}><input className="cb-input" type="password" autoComplete="off" value={form.apiKey} onChange={set("apiKey")} required={!provider} /></Field>
        <Field label="Models" hint="One per line." err={error}><textarea className="cb-input" style={{ height: 132, paddingBlock: 10 }} value={form.modelIds} onChange={set("modelIds")} required spellCheck={false} /></Field>
        <footer className="mt-auto flex justify-end gap-2 pt-2"><button type="button" className="cb-btn" onClick={onClose}>Cancel</button><button className="cb-btn cb-btn-ink" disabled={busy}>{busy ? "Saving…" : "Save"}</button></footer>
      </motion.form>
    </motion.div>
  );
}

function ProvidersView({ providers, notices, error, reload, toast }: { providers: Provider[] | null; notices: AppNotice[]; error: string | null; reload: () => void; toast: Toast }) {
  const [sheet, setSheet] = useState<Provider | "new" | null>(null);
  const close = useCallback(() => setSheet(null), []);
  const settings = useLive<{ settings: GatewaySettings }>("settings", 15000);
  const change = async (changes: Partial<GatewaySettings>) => { try { await api("settings", "PUT", changes); } catch (problem) { toast((problem as Error).message, true); } await settings.reload(); reload(); };
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5"><p className="cb-muted text-[13.5px]">These come from ZCode. Changes here are saved there.</p><button type="button" className="cb-btn cb-btn-ink" onClick={() => setSheet("new")}><Plus size={16} aria-hidden="true" />Add provider</button></div>
      {!providers && <div className="cb-pane p-10 text-center text-[13.5px]">{error ?? "Loading…"}</div>}
      {settings.data && <div className="cb-pane px-5 py-4"><Row title="Route new providers automatically" desc="Anything you add in ZCode, or in Codex with its own API key, is connected right away"><Switch label="Route new providers automatically" on={settings.data.settings.autoRoute} onChange={(on) => void change({ autoRoute: on })} /></Row></div>}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{providers?.map((p, i) => <ProviderCard key={p.id} p={p} i={i} problem={notices.find((n) => n.provider === p.id && n.kind !== "added")} reload={reload} toast={toast} onEdit={() => setSheet(p)} />)}</div>
      {settings.data && <div className="cb-pane px-5 py-4"><Row title="I pay for GLM by use" desc="Only for a normal GLM key. A GLM Coding Plan works in ZCode itself and nowhere else, so leave this off for a plan"><Switch label="Route GLM, because I pay for it by use" on={settings.data.settings.routeGlm} onChange={(on) => void change({ routeGlm: on })} /></Row></div>}
      <AnimatePresence>{sheet && <ProviderSheet key="sheet" provider={sheet === "new" ? null : sheet} onClose={close} onSaved={reload} toast={toast} />}</AnimatePresence>
    </div>
  );
}

/* ── Settings ───────────────────────────────────────────────────────────── */
const RATES = [{ id: "0.3", label: "Gentle" }, { id: "0.5", label: "Balanced" }, { id: "0.7", label: "Strong" }];
const PALETTES: { id: Palette; label: string }[] = [{ id: "sage", label: "Sage" }, { id: "mono", label: "Mono" }, { id: "ocean", label: "Ocean" }, { id: "pastel", label: "Pastel" }];

const UPDATE_TEXT: Record<string, string> = {
  idle: "Looks for a new version once a day", checking: "Looking for a new version…", current: "This is the newest version", installing: "Downloading about 90 MB, then this window closes and the app comes back in the tray.",
};

function SettingsView({ gateway, look, toast, onRestart, go }: { go: (view: View) => void; gateway: GatewayInfo | undefined; look: ReturnType<typeof useLook>; toast: Toast; onRestart: () => void }) {
  const { data, error, reload } = useLive<{ settings: GatewaySettings }>("settings", 15000);
  const native = useNative();
  const [draft, setDraft] = useState<Partial<GatewaySettings>>({});
  const [key, setKey] = useState("");
  const [check, setCheck] = useState<TestResult | "busy" | null>(null);
  if (!data) return <div className="cb-pane p-10 text-center text-[13.5px]">{error ?? "Loading…"}</div>;
  const s = { ...data.settings, ...draft };
  const save = async (changes: Partial<GatewaySettings>) => {
    try { await api("settings", "PUT", changes); toast("Saved"); } catch (problem) { toast((problem as Error).message, true); }
    await reload(); setDraft({});
  };
  const slider = (field: "triggerTokens" | "preserveTokens", min: number, max: number, step: number, label: string) => {
    const commit = () => { if (draft[field] !== undefined && draft[field] !== data.settings[field]) void save({ [field]: draft[field] }); };
    return <label className="grid w-[260px] max-w-full gap-0.5"><span className="flex justify-between text-[12.5px] font-semibold"><span className="sr-only">{label}</span><span>{num(s[field])} tokens</span></span><input type="range" className="cb-range" aria-label={label} min={min} max={max} step={step} value={s[field]} onChange={(e) => setDraft({ ...draft, [field]: Number(e.target.value) })} onPointerUp={commit} onKeyUp={commit} onBlur={commit} /></label>;
  };
  const clearChats = async () => { try { const { cleared } = await api<{ cleared: number }>("chats/clear", "POST", {}); toast(`Deleted ${num(cleared)} saved ${cleared === 1 ? "chat" : "chats"}`); } catch (problem) { toast((problem as Error).message, true); } };
  const test = async () => { setCheck("busy"); try { setCheck(await api<TestResult>("scaledown/test", "POST", {})); } catch (problem) { setCheck({ ok: false, ms: 0, message: (problem as Error).message }); } };
  const saveKey = async () => { try { await api("key", "PUT", { key }); setKey(""); toast("Key saved"); await test(); } catch (problem) { toast((problem as Error).message, true); } };
  return (
    <div className="grid items-start gap-4 xl:grid-cols-2">
      <SetCard i={0} title="Long chats" sub="How older history is condensed. Changes apply to the next request." action={<Switch label="Shrink long chats" on={s.compactionEnabled} onChange={(on) => void save({ compactionEnabled: on })} />}>
        <Row title="Start at" desc="The usual point. Slow and small models start sooner by themselves, as shown under Providers">{slider("triggerTokens", 40000, 400000, 10000, "Start shrinking at")}</Row>
        <Row title="Always keep recent" desc="The latest part of a chat is never changed">{slider("preserveTokens", 10000, 100000, 5000, "Recent tokens to keep")}</Row>
        <Row title="Strength" desc="Balanced kept every fact in testing; Strong lost about one in five"><Segmented small label="Strength" items={RATES.some((r) => r.id === String(s.compressRate)) ? RATES : [...RATES, { id: String(s.compressRate), label: s.compressRate === "auto" ? "Auto" : `Custom ${s.compressRate}` }]} value={String(s.compressRate)} onChange={(id) => void save({ compressRate: id === "auto" ? "auto" : Number(id) })} /></Row>
        <Row title="Remember shrunk chats" desc={gateway && !gateway.canRemember ? "Works once the ThriftyPiggy app has started the gateway" : `Encrypted on this PC, so a restart costs nothing. Deleted after 7 days unused. ${num(gateway?.savedChats ?? 0)} saved.`}><span className="flex items-center gap-2.5">{Boolean(gateway?.savedChats) && <button type="button" className="cb-btn cb-btn-sm" onClick={() => void clearChats()}>Clear</button>}<Switch label="Remember shrunk chats" on={s.rememberChats} onChange={(on) => void save({ rememberChats: on })} /></span></Row>
      </SetCard>
      <SetCard i={1} title="ScaleDown key" sub="Kept in the .env file on this PC and never shown here.">
        <Row title={gateway?.scaledownKeyConfigured ? "Key saved" : "No key yet"} desc="The check sends a short sample, which uses a tiny amount of credit"><button type="button" className="cb-btn cb-btn-sm" disabled={check === "busy" || !gateway?.scaledownKeyConfigured} onClick={() => void test()}>{check === "busy" ? "Checking…" : "Check key"}</button></Row>
        {check && check !== "busy" && <p className="flex items-center gap-1.5 text-[13px]" role="status">{check.ok ? <Check size={15} className="text-[var(--cb-up)]" aria-hidden="true" /> : <CircleAlert size={15} className="text-[var(--cb-down)]" aria-hidden="true" />}{check.ok ? `ScaleDown replied in ${seconds(check.ms)}` : check.message}</p>}
        <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); void saveKey(); }}><div className="flex-1"><Field label={gateway?.scaledownKeyConfigured ? "Replace key" : "Add key"}><input className="cb-input" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} /></Field></div><button className="cb-btn" disabled={!key.trim()}>Save key</button></form>
      </SetCard>
      <SetCard i={2} title="Appearance" sub="Used here and in the tray panel.">
        <Row title="Theme" desc="System follows Windows"><Segmented<ThemeChoice> small label="Theme" items={[{ id: "system", label: "System" }, { id: "light", label: "Light" }, { id: "dark", label: "Dark" }]} value={look.theme} onChange={(theme) => look.change({ theme })} /></Row>
        <Row title="Colors" desc="Four palettes"><Segmented small label="Colors" items={PALETTES} value={look.palette} onChange={(palette) => look.change({ palette })} /></Row>
      </SetCard>
      <SetCard i={3} title="App" sub={gateway ? `Gateway running since ${new Date(gateway.startedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "Gateway stopped"}>
        {isNative ? <>
          <Row title="Start with Windows" desc="Opens in the tray and starts the gateway"><Switch label="Start with Windows" on={native?.autostart ?? false} onChange={(on) => tellApp("autostart", { on })} /></Row>
          <Row title="Gateway" desc="Replies in progress finish first"><button type="button" className="cb-btn cb-btn-sm" onClick={onRestart}><RotateCw size={14} aria-hidden="true" />Restart</button></Row>
          <Row title={`Version ${native?.version ?? ""}`} desc={native?.update.status === "available" ? `Version ${native.update.version} is ready. ZCode can stay open.` : native?.update.problem ?? UPDATE_TEXT[native?.update.status ?? "idle"] ?? ""}>{native?.update.status === "available"
            ? <button type="button" className="cb-btn cb-btn-ink cb-btn-sm" onClick={() => tellApp("update-install")}>Install {native.update.version}</button>
            : <button type="button" className="cb-btn cb-btn-sm" disabled={["checking", "installing"].includes(native?.update.status ?? "")} onClick={() => tellApp("update-check")}>Check for updates</button>}</Row>
          <Row title="Logs" desc="Sizes, timings and errors only"><button type="button" className="cb-btn cb-btn-sm" onClick={() => tellApp("folder")}><FolderOpen size={14} aria-hidden="true" />Open folder</button></Row>
        </> : <p className="cb-muted text-[13px]">Open the ThriftyPiggy app from the tray to restart the gateway or start it with Windows.</p>}
      </SetCard>
      <div className="xl:col-span-2"><CheckCard i={4} toast={toast} go={(view) => go(view as View)} /></div>
    </div>
  );
}

/** Focus starts on the page itself, so opening the window does not ring its first button. */
export const takeFocus = (element: HTMLElement | null) => element?.focus({ preventScroll: true });

/* ── the window ─────────────────────────────────────────────────────────── */
export default function App() {
  const look = useLook();
  const [view, setView] = useState<View>(viewFromHash);
  const [range, setRange] = useState<Range>("7d");
  const overview = useLive<Overview>(`overview?range=${range}`);
  const providers = useLive<{ providers: Provider[]; others: OtherRoute[] }>("providers", 10000);
  const known: Known[] = [...(providers.data?.providers ?? []), ...(providers.data?.others ?? [])];
  const alerts = useLive<{ notices: AppNotice[] }>("notices", 5000);
  const notices = alerts.data?.notices ?? [];
  const problems = new Set(notices.filter((n) => n.view === "providers" && n.kind !== "added").map((n) => n.provider)).size;
  const hide = async (id: string) => { await api("notices/hide", "POST", { ids: [id] }).catch(() => undefined); await alerts.reload(); };
  const answer = async (shrinkDocuments: "yes" | "no") => {
    try { await api("settings", "PUT", { shrinkDocuments }); toast("Saved. You can change this under Documents."); } catch (problem) { toast((problem as Error).message, true); }
    await alerts.reload();
  };
  const [toasts, setToasts] = useState<{ id: number; text: string; bad: boolean }[]>([]);
  const toast = useCallback<Toast>((text, bad = false) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, text, bad }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), bad ? 6000 : 3000);
  }, []);
  useEffect(() => { const sync = () => setView(viewFromHash()); window.addEventListener("hashchange", sync); return () => window.removeEventListener("hashchange", sync); }, []);
  const go = (next: View) => { location.hash = `#/${next}`; };
  const names = Object.fromEntries(known.map((p) => [p.id, p.name]));
  const down = overview.error !== null;
  const gateway = down ? undefined : overview.data?.gateway;
  const isNew = overview.data?.gateway.welcomed === false;
  const finish = async () => { try { await api("settings", "PUT", { welcomed: true }); go("overview"); } catch (problem) { toast((problem as Error).message, true); } await overview.reload(); };
  const restart = () => { tellApp("restart"); toast("Restarting the gateway"); };
  const status = down ? "Gateway stopped" : gateway?.compacting ? "Shrinking a chat" : gateway ? "Gateway running" : "Connecting";
  return (
    <Providers.Provider value={{ list: known, dark: look.dark }}>
    <div data-theme={look.dark ? "dark" : "light"} data-palette={look.palette} className="cb relative isolate flex h-dvh w-full flex-col overflow-hidden">
      <div className="cb-mesh pointer-events-none absolute inset-0 -z-10 overflow-hidden" aria-hidden="true"><i /><i /><i /></div>
      <header className="mx-auto grid w-full max-w-[90rem] grid-cols-[1fr_auto] items-center gap-3 px-5 pb-4 pt-5 lg:grid-cols-[1fr_auto_1fr] lg:px-8">
        <div className="flex items-center gap-3"><img src="/app/icon.svg" alt="" className="h-10 w-10" /><span className="grid leading-[1.2]"><b className="text-[17px] font-bold tracking-[-0.02em]">ThriftyPiggy</b><small className="cb-muted text-xs">Works with ScaleDown</small></span></div>
        <div className="min-w-0 max-lg:order-3 max-lg:col-span-2 max-lg:justify-self-center">{!isNew && <PillTabs<View> variant="ink" label="Pages" value={view} onSelect={go} items={VIEWS.map(({ id, label }) => ({ id, label: id === "providers" && problems ? `${label} (${problems})` : label }))} />}</div>
        <div className="flex items-center gap-2 justify-self-end">
          <span className="cb-pane inline-flex h-9 items-center gap-2 px-3.5 text-[12.5px] font-semibold" style={{ borderRadius: 999 }} role="status"><i className={`relative h-2 w-2 rounded-full ${down ? "bg-[var(--cb-down)]" : `bg-[var(--cb-up)] text-[var(--cb-up)] ${gateway?.compacting ? "cb-ping" : ""}`}`} aria-hidden="true" />{status}</span>
          <button type="button" className="cb-btn cb-btn-ghost" style={{ width: 40, padding: 0 }} aria-label={look.dark ? "Use light theme" : "Use dark theme"} onClick={() => look.change({ theme: look.dark ? "light" : "dark" })}>{look.dark ? <Sun size={18} /> : <Moon size={18} />}</button>
        </div>
      </header>
      <main key={view} tabIndex={-1} ref={takeFocus} className="cb-scroll min-h-0 flex-1 overflow-y-auto" style={{ outline: "none" }}>
        <div className="mx-auto grid w-full max-w-[90rem] gap-5 px-5 pb-10 lg:px-8">
          {!isNew && <RiseTitle text={VIEWS.find((v) => v.id === view)!.label} />}
          {down && <Notice icon={TriangleAlert} action={isNative ? <button type="button" className="cb-btn cb-btn-sm" onClick={restart}>Start gateway</button> : undefined}>The gateway is not running, so connected apps cannot reach your providers. The figures below may be out of date.</Notice>}
          {isNew ? <Welcome hasKey={overview.data!.gateway.scaledownKeyConfigured} toast={toast} onDone={finish} /> : <>
          {view === "overview" && notices.filter((n) => !n.hidden).map((n) => <Notice key={n.id} icon={n.kind === "added" ? Check : n.kind === "question" ? FileText : TriangleAlert} action={n.kind === "question" ? <span className="flex gap-2"><button type="button" className="cb-btn cb-btn-ink cb-btn-sm" onClick={() => void answer("yes")}>Yes, shorten them</button><button type="button" className="cb-btn cb-btn-sm" onClick={() => void answer("no")}>No</button></span> : <span className="flex gap-2"><button type="button" className="cb-btn cb-btn-sm" onClick={() => go(n.view)}>{n.view === "settings" ? "Open settings" : "Show"}</button><button type="button" className="cb-btn cb-btn-ghost cb-btn-sm" onClick={() => void hide(n.id)}>Hide<span className="sr-only"> {n.title}</span></button></span>}><b className="font-semibold">{n.title}{n.kind === "question" ? "" : "."}</b> {n.text}</Notice>)}
          {view === "overview" && <OverviewView range={range} setRange={setRange} data={overview.data} names={names} go={go} />}
          {view === "activity" && <ActivityView names={names} others={providers.data?.others ?? []} toast={toast} />}
          {view === "apps" && <AppsView toast={toast} go={go} />}
          {view === "providers" && <ProvidersView notices={notices} providers={providers.data?.providers ?? null} error={providers.error} reload={() => void providers.reload()} toast={toast} />}
          {view === "auto" && <AutoView toast={toast} />}
          {view === "documents" && <DocumentsView toast={toast} onAnswer={() => void alerts.reload()} go={go} />}
          {view === "settings" && <SettingsView gateway={gateway} look={look} toast={toast} onRestart={restart} go={go} />}
          </>}
        </div>
      </main>
      <div className="pointer-events-none fixed inset-x-3 bottom-5 z-[90] grid justify-items-center gap-2" role="status" aria-live="polite">
        <AnimatePresence>{toasts.map((t) => (
          <motion.div key={t.id} layout className="flex max-w-[460px] items-center gap-2.5 rounded-[22px] bg-[var(--cb-pill)] px-4 py-2.5 text-[13.5px] font-semibold text-[var(--cb-on-pill)] shadow-[var(--cb-shadow-pop)]" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }} transition={{ duration: 0.35, ease: BACK }}>{t.bad ? <CircleAlert size={16} className="flex-none" aria-hidden="true" /> : <Check size={16} className="flex-none" aria-hidden="true" />}{t.text}</motion.div>
        ))}</AnimatePresence>
      </div>
    </div>
    </Providers.Provider>
  );
}
