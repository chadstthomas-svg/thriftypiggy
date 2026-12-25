// Previews that open when a dashboard card is hovered or focused.
// HoverCard is adapted from 21st.dev/@kuratlielia/components/hover-card, and the chart that moves the
// headline number from Prestige UI's Stat Card (21st.dev/@vora-aryan/components/prestige-stat-card, MIT).
// Fills follows Kokonut UI's AI Context Meter (21st.dev/@kokonutd/components/kokonut-ai-context-meter, MIT).
import { forwardRef, useContext, useEffect, useId, useRef, useState, useSyncExternalStore, type FocusEvent, type HTMLAttributes, type PointerEvent, type ReactElement, type ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import { ArrowDown, ArrowUp, Check, Hourglass, RefreshCw, TriangleAlert, type LucideIcon } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion, type HTMLMotionProps } from "motion/react";
import { EXPO } from "./corbel";
import { Logo, Providers } from "./App";
import { slotTitle } from "./charts";
import { compact, inOneUnit, moneyIn, moneyOf, num, pct, savedIn, seconds, usd, type ActivityEvent, type Billing, type Overview, type Parts, type Slot, type Totals, type Trend } from "./api";

/* ── the card ───────────────────────────────────────────────────────────── */
const CLOSE_DELAY = 140;
/** Moving to another card within this time opens its preview almost at once. */
const SKIP_WINDOW = 300;
/** Even then it waits this long, so crossing a neighbour on the way into a preview does not steal it. */
const INTENT = 80;

let openId: string | null = null;
let closedAt = -Infinity;
const listeners = new Set<() => void>();
const cards = {
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  get: () => openId,
  warm: () => openId !== null || performance.now() - closedAt < SKIP_WINDOW,
  open(id: string) { if (openId !== id) { openId = id; listeners.forEach((l) => l()); } },
  close(id: string) { if (openId === id) { openId = null; closedAt = performance.now(); listeners.forEach((l) => l()); } },
};

const Surface = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(function Surface(props, ref) {
  const still = useReducedMotion();
  const away = { opacity: 0, scale: still ? 1 : 0.96 };
  return <motion.div {...(props as HTMLMotionProps<"div">)} ref={ref} className="cb-float cb-scroll z-[60] max-h-[var(--radix-popover-content-available-height)] w-[320px] max-w-[calc(100vw-24px)] overflow-y-auto rounded-[20px] p-4 text-[13px] has-[[data-wide]]:sm:w-[600px]" style={{ ...props.style, transformOrigin: "var(--radix-popover-content-transform-origin)" }}
    initial={away} animate={{ opacity: 1, scale: 1 }} exit={{ ...away, transition: { duration: 0.12 } }} transition={{ duration: 0.2, ease: EXPO }} />;
});

/** A preview floats above the page, so the wheel would do nothing there. Close it and scroll what is behind it. */
const scrollBehind = (from: HTMLElement | null, by: number) => {
  let box = from?.parentElement;
  while (box && !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
  (box ?? document.scrollingElement)?.scrollBy({ top: by });
};

/** Opens after a short hover or on keyboard focus, stays while the pointer is in it, closes on leave or Escape. A tap toggles it. */
export function HoverCard({ children, content, side = "bottom", align = "start", openDelay = 300 }: { children: ReactElement; content: ReactNode; side?: "top" | "bottom" | "left" | "right"; align?: "start" | "center" | "end"; openDelay?: number }) {
  const id = useId();
  const open = useSyncExternalStore(cards.subscribe, cards.get) === id;
  const trigger = useRef<HTMLDivElement>(null);
  const timers = useRef({ open: 0, close: 0 });
  const inside = useRef({ trigger: false, card: false, focus: false });
  const dismissed = useRef(false); // by Escape, so a resting pointer does not open it again
  useEffect(() => { const pending = timers.current; return () => { window.clearTimeout(pending.open); window.clearTimeout(pending.close); cards.close(id); }; }, [id]);

  const stop = () => { window.clearTimeout(timers.current.open); window.clearTimeout(timers.current.close); };
  const show = () => { stop(); dismissed.current = false; cards.open(id); };
  const hide = () => { stop(); cards.close(id); };
  const soon = () => {
    stop();
    if (!dismissed.current && !open) timers.current.open = window.setTimeout(() => cards.open(id), cards.warm() ? INTENT : openDelay);
  };
  const later = () => {
    stop();
    const { trigger: over, card, focus } = inside.current;
    if (!over && !card && !focus) timers.current.close = window.setTimeout(() => cards.close(id), CLOSE_DELAY);
  };
  const mouse = (event: PointerEvent) => event.pointerType !== "touch";

  return (
    <Popover.Root open={open} onOpenChange={(next) => { if (!next) hide(); }}>
      <Popover.Anchor asChild ref={trigger} aria-describedby={open ? `${id}-card` : undefined} data-hover-card={open ? "open" : "closed"}
        onPointerEnter={(e: PointerEvent) => { if (mouse(e)) { inside.current.trigger = true; soon(); } }}
        // React misses the enter when what the pointer came from was just removed, such as another page or preview.
        onPointerMove={(e: PointerEvent) => { if (mouse(e) && !inside.current.trigger) { inside.current.trigger = true; soon(); } }}
        onPointerLeave={(e: PointerEvent) => { if (mouse(e)) { inside.current.trigger = false; dismissed.current = false; later(); } }}
        onPointerUp={(e: PointerEvent) => { if (!mouse(e)) { if (open) hide(); else show(); } }}
        onFocus={(e: FocusEvent<HTMLElement>) => { if (e.target === e.currentTarget && e.currentTarget.matches(":focus-visible")) { inside.current.focus = true; show(); } }}
        onBlur={() => { inside.current.focus = false; dismissed.current = false; later(); }}
      >{children}</Popover.Anchor>
      <AnimatePresence>
        {open && (
          <Popover.Portal forceMount key="card" container={document.querySelector<HTMLElement>(".cb")}>
            <Popover.Content forceMount asChild id={`${id}-card`} role="tooltip" side={side} align={align} sideOffset={10} collisionPadding={12}
              onOpenAutoFocus={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()}
              onWheel={(e) => { inside.current.card = false; hide(); scrollBehind(trigger.current, e.deltaY); }}
              onEscapeKeyDown={() => { dismissed.current = true; }}
              onInteractOutside={(e) => { if (trigger.current?.contains(e.target as Node)) e.preventDefault(); }}
              onPointerEnter={(e: PointerEvent) => { if (mouse(e)) { inside.current.card = true; window.clearTimeout(timers.current.close); } }}
              onPointerLeave={(e: PointerEvent) => { if (mouse(e)) { inside.current.card = false; later(); } }}
            ><Surface>{content}</Surface></Popover.Content>
          </Popover.Portal>
        )}
      </AnimatePresence>
    </Popover.Root>
  );
}

/* ── what is in it ──────────────────────────────────────────────────────── */
/** One bar per hour or day. `base` stacks a second, quieter part under it. */
interface Point { label: string; value: number | null; base?: number; text?: string }
type Rows = [label: string, value: ReactNode][];
/** Colours the headline, and says beside it what the colour means. `good` is null for what is neither, just how it works. */
interface Verdict { good: boolean | null; icon: LucideIcon; text: string; why?: string }

function Preview({ title, icon, headline, period, verdict, points = [], color = "var(--sd-saved)", format, rows, note, legend }: {
  title: string; icon?: ReactNode; headline: string; period: string; verdict?: Verdict | null; points?: Point[]; color?: string; format: (n: number) => string; rows: Rows; note?: ReactNode; legend?: ReactNode;
}) {
  const [hot, setHot] = useState<number | null>(null);
  const max = Math.max(...points.map((p) => (p.value ?? 0) + (p.base ?? 0)), 0);
  const point = hot === null ? null : points[hot];
  const tone = !verdict || verdict.good === null ? "" : verdict.good ? "text-[var(--cb-up)]" : "text-[var(--cb-down)]";
  return (
    <div className="grid gap-3">
      <header className="grid gap-0.5">
        <h3 className="cb-muted flex items-center gap-2 text-[12.5px] font-semibold">{icon}{title}</h3>
        <p className={`text-[26px] font-semibold leading-[1.15] tracking-[-0.025em] ${tone}`} style={{ fontVariantNumeric: "proportional-nums" }}>{point ? point.text ?? (point.value === null ? "—" : format(point.value)) : headline}</p>
        <p className="cb-faint text-xs">{point ? point.label : period}</p>
        {verdict && <p className={`mt-1 flex items-start gap-1 text-xs font-semibold ${tone || "cb-muted"}`}><verdict.icon size={14} className="mt-px flex-none" aria-hidden="true" />{verdict.text}</p>}
      </header>
      {max > 0 && points.length > 1 && (
        <div aria-hidden="true">
          <div className="flex h-[68px] border-b border-[var(--cb-line-2)]" onPointerLeave={() => setHot(null)}>
            {points.map((p, i) => (
              <span key={i} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end px-px" onPointerEnter={() => setHot(i)}>
                {(p.value ?? 0) > 0 && <motion.i className="block w-full max-w-[24px] rounded-t-[4px] transition-opacity" style={{ background: color, opacity: hot === null || hot === i ? 1 : 0.4, marginBottom: p.base ? 2 : 0 }} initial={{ height: 0 }} animate={{ height: `max(2px, ${((p.value ?? 0) / max) * 100}%)` }} transition={{ duration: 0.5, ease: EXPO }} />}
                {(p.base ?? 0) > 0 && <motion.i className={`block w-full max-w-[24px] transition-opacity ${p.value ? "" : "rounded-t-[4px]"}`} style={{ background: "var(--sd-sent)", opacity: hot === null || hot === i ? 1 : 0.4 }} initial={{ height: 0 }} animate={{ height: `max(2px, ${(p.base! / max) * 100}%)` }} transition={{ duration: 0.5, ease: EXPO }} />}
              </span>
            ))}
          </div>
          <p className="cb-faint mt-1 flex justify-between text-[11px]"><span>{points[0]!.label}</span>{legend}<span>{points.at(-1)!.label}</span></p>
        </div>
      )}
      <dl className="m-0 grid gap-1.5">{rows.map(([k, v]) => <div key={k} className="flex justify-between gap-4"><dt className="cb-muted">{k}</dt><dd className="m-0 text-right font-semibold">{v}</dd></div>)}</dl>
      {note && <p className="cb-faint border-t border-[var(--cb-line)] pt-2.5 text-xs">{note}</p>}
    </div>
  );
}

const PERIOD = { "24h": "Last 24 hours", "7d": "Last 7 days", "30d": "Last 30 days" };
const over = (data: Overview, value: (slot: Slot) => number | null): Point[] => data.series.map((s) => ({ label: slotTitle(s, data.unit), value: value(s) }));

const UNPRICED: [Billing, string][] = [["own", "your own hardware"], ["plan", "covered by a plan"], ["list", "no known price"]];
const BASIS = "Estimate at list prices from OpenRouter and models.dev";
const AND = new Intl.ListFormat("en-US");
/** Says what the estimate rests on, and which providers are not in it. With `listed`, those valued at list price are in it. */
function CostNote({ data, names, extra, listed }: { data: Overview; names: Record<string, string>; extra?: string; listed?: boolean }) {
  const left = UNPRICED.flatMap(([kind, why]) => {
    const who = Object.entries(data.providers).filter(([, v]) => v.metered > 0 && !v.priced && !(listed && v.valued) && v.billing === kind).map(([id]) => names[id] ?? id);
    return who.length ? [`${AND.format(who)} (${why})`] : [];
  });
  const day = new Date(data.pricesFrom).toLocaleDateString("en-US", { month: "long", day: "numeric" });
  return <>{data.totals.priced || (listed && data.totals.valued) ? `${BASIS}, ${day}.` : ""}{left.length > 0 && ` Not counted: ${AND.format(left)}.`}{extra && ` ${extra}`}</>;
}

export function SavedPreview({ data, names }: { data: Overview; names: Record<string, string> }) {
  const { totals: t } = data;
  const rows: Rows = [["Asked to send", compact(t.before)], ["Actually sent", compact(t.after)]];
  const money = moneyOf(t);
  if (!money) return <Preview title="Input tokens saved" headline={compact(t.saved)} period={PERIOD[data.range]} points={over(data, (s) => s.saved)} format={compact} rows={rows} note={<CostNote data={data} names={names} extra="So there is no dollar figure yet." />} />;
  return <Preview title="Saved tokens as money" headline={usd(money.saved)} period={`${PERIOD[data.range]}${money.listed ? ", at list price" : ""}`} points={over(data, (s) => (money.listed ? s.worthSaved : s.moneySaved))} format={usd}
    rows={[["Without shrinking", usd(money.full)], ["With shrinking", usd(money.now)], ...(!money.listed && t.valued ? [["Plans and own hardware", `${usd(t.worthSaved)} at list price`] as [string, string]] : []), ...rows]} note={<CostNote data={data} names={names} listed extra="ScaleDown's own charge is not included." />} />;
}

export function RequestsPreview({ data }: { data: Overview }) {
  const { totals: t } = data;
  const average = t.paid / t.priced;
  return <Preview title="Requests" headline={num(t.requests)} period={PERIOD[data.range]} points={over(data, (s) => s.requests)} color="var(--cb-primary)" format={(n) => `${num(n)}`}
    rows={[["Succeeded", t.requests ? pct((t.requests - t.errors) / t.requests) : "—"], ["Average time", t.requests ? seconds(t.ms / t.requests) : "—"], ["Tokens in replies", compact(t.output)], ...(t.priced ? [["Average cost", inOneUnit(average)(average)] as [string, string]] : [])]} />;
}

export function CachePreview({ data, names }: { data: Overview; names: Record<string, string> }) {
  const { totals: t } = data;
  return <Preview title="Read from the providers' caches" headline={t.cacheRate === null ? "—" : pct(t.cacheRate)} period={PERIOD[data.range]} points={over(data, (s) => s.cacheRate)} format={pct}
    rows={[["From cache", compact(t.cached)], ["Read fresh", compact(t.input - t.cached)], ...(t.priced ? [["Cut from the bill", usd(t.cacheCut)] as [string, string]] : [])]}
    note={t.priced ? <CostNote data={data} names={names} /> : "Cached tokens cost less. The counts come from the providers' own usage reports."} />;
}

export function ShrunkPreview({ data }: { data: Overview }) {
  const { totals: t } = data;
  return <Preview title="Chats shrunk" headline={num(t.compactions)} period={PERIOD[data.range]} points={over(data, (s) => s.compactions)} color="var(--cb-primary)" format={num}
    rows={[["Requests that were shorter", `${num(t.compacted)} of ${num(t.requests)}`], ["Saved per shorter request", t.compacted ? compact(t.saved / t.compacted) : "—"], ["Sent in full instead", num(t.failures)]]}
    note="Older history is condensed once, then reused by every request that follows." />;
}

export function SpendPreview({ data, names }: { data: Overview; names: Record<string, string> }) {
  const { totals: t } = data;
  if (!t.priced) return <Preview title="Share saved" headline={pct(t.percentSaved)} period={PERIOD[data.range]} points={over(data, (s) => (s.before ? s.percentSaved : null))} format={pct} rows={[["Asked to send", compact(t.before)], ["Actually sent", compact(t.after)]]} note={<CostNote data={data} names={names} />} />;
  return <Preview title="Estimated spend" headline={usd(t.paid)} period={PERIOD[data.range]} points={over(data, (s) => s.paid)} color="var(--cb-primary)" format={usd}
    rows={[["Input", usd(t.paid - t.reply)], ["Replies", usd(t.reply)], ["Without shrinking", usd(t.full)], [t.moneySaved < 0 ? "Higher by" : "Lower by", t.full ? pct(Math.abs(t.moneySaved) / t.full) : "—"]]} note={<CostNote data={data} names={names} />} />;
}

const Key = ({ color, label }: { color: string; label: string }) => <span className="inline-flex items-center gap-1"><i className="h-2 w-2 rounded-[2px]" style={{ background: color }} />{label}</span>;
const LEGEND = <span className="inline-flex gap-2.5"><Key color="var(--sd-saved)" label="Saved" /><Key color="var(--sd-sent)" label="Sent" /></span>;

const PARTS: [key: Exclude<keyof Parts, "toolCount">, label: string, color: string][] = [
  ["system", "System prompt", "var(--sd-p1)"], ["tools", "Tools", "var(--sd-p2)"], ["shrunk", "Shrunk history", "var(--sd-p3)"], ["earlier", "Earlier messages", "var(--sd-p4)"], ["recent", "Recent messages", "var(--sd-p5)"],
];
/** What a request consisted of: one bar up to the point where the chat shrinks, and the figures below it. */
function Fills({ title, parts, start, window: most, rate = 1 }: { title: string; parts: Parts; start?: number; window?: number; rate?: number }) {
  const [hot, setHot] = useState<string | null>(null);
  const shown = PARTS.filter(([key]) => parts[key] > 0);
  const total = shown.reduce((sum, [key]) => sum + parts[key], 0);
  if (!total) return null;
  const scale = Math.max(total, (start ?? 0) * 1.04);
  return (
    <section className="grid content-start gap-2 border-[var(--cb-line)] max-sm:border-t max-sm:pt-3 sm:border-l sm:pl-5" onPointerLeave={() => setHot(null)}>
      <h4 className="flex justify-between gap-3 text-[12.5px] font-semibold"><span>{title}</span><span className="cb-muted">About {compact(total)}</span></h4>
      <div className="relative" aria-hidden="true">
        <div className="flex h-2.5 gap-[2px] overflow-hidden rounded-[4px] bg-[var(--cb-well)]">
          {shown.map(([key, , color]) => <i key={key} className="h-full min-w-[2px] transition-opacity" style={{ width: `${(parts[key] / scale) * 100}%`, background: color, opacity: hot === null || hot === key ? 1 : 0.35 }} onPointerEnter={() => setHot(key)} />)}
        </div>
        {start !== undefined && <i className="absolute -bottom-1 -top-1 w-[2px] rounded-full bg-[var(--cb-text)] shadow-[0_0_0_2px_var(--cb-float)]" style={{ left: `calc(${(start / scale) * 100}% - 1px)` }} />}
      </div>
      <dl className="m-0 grid text-[12.5px]">
        {shown.map(([key, label, color]) => (
          <div key={key} className={`-mx-1.5 flex items-center gap-2 rounded-md px-1.5 py-[3px] ${hot === key ? "bg-[var(--cb-well)]" : ""}`} onPointerEnter={() => setHot(key)}>
            <dt className="flex min-w-0 flex-1 items-center gap-2"><i className="h-2 w-2 flex-none rounded-[2px]" style={{ background: color }} aria-hidden="true" />{key === "tools" ? `${num(parts.toolCount)} ${parts.toolCount === 1 ? "tool" : "tools"}` : label}</dt>
            <dd className="m-0 font-semibold">{compact(parts[key])}</dd><dd className="cb-faint m-0 w-9 text-right">{pct(parts[key] / total)}</dd>
          </div>
        ))}
      </dl>
      {start !== undefined && <p className="cb-faint text-xs">The line marks where this chat shrinks{Math.abs(rate - 1) < 0.02 ? `, at about ${compact(start)}` : `: ${compact(start / rate)} in the settings, about ${compact(start)} as this model counts`}.{most ? ` The model takes up to ${compact(most)}.` : ""}</p>}
    </section>
  );
}

/** The figures, with what filled the request beside them where there is room. */
const Beside = ({ children, fills }: { children: ReactNode; fills: ReactNode }) => (fills ? <div data-wide className="grid gap-x-5 gap-y-3 sm:grid-cols-2">{children}{fills}</div> : <>{children}</>);

export function ProviderPreview({ id, name, usage: u, unit, billing, period }: { id: string; name: string; usage: (Totals & { trend: Trend[] }) | null; unit: "hour" | "day"; billing: Billing; period: string }) {
  const { list } = useContext(Providers);
  const big = list.find((p) => p.id === id)?.biggest;
  if (!u) return <Preview title={name} icon={<Logo id={id} size={20} />} headline="Not used yet" period={period} format={num} rows={[]} note="Figures show up here after the first request." />;
  const points = u.trend.map((s) => ({ label: slotTitle(s, unit), value: s.saved, base: s.sent, text: `${compact(s.sent)} sent` + (s.saved ? `, ${compact(s.saved)} saved` : "") }));
  const money = moneyOf(u);
  const why = WHY_FREE[billing];
  // Usually one model, sometimes a few with different prices.
  const like = [...new Set((list.find((p) => p.id === id)?.worth ?? []).flatMap((one) => (one.like ? [one.like.name] : [])))];
  return <Beside fills={big && <Fills title="Its largest recent request" {...big} />}><Preview title={name} icon={<Logo id={id} size={20} />} headline={money ? usd(money.now) : `${compact(u.after)} tokens`} period={`${!money ? "Sent" : money.listed ? "Worth at list price" : "Estimated cost"}, ${period.toLowerCase()}`} points={points} legend={LEGEND} format={compact}
    rows={[...(money ? [["Without shrinking", usd(money.full)], ["Saved", `${usd(money.saved)}, ${compact(u.saved)} tokens`]] as [string, string][] : []), ["Cache hits", u.cacheRate === null ? "—" : pct(u.cacheRate)], ["Average time", u.requests ? seconds(u.ms / u.requests) : "—"], ["Tokens in replies", compact(u.output)], ["Did not succeed", `${num(u.errors)} of ${num(u.requests)}`]]}
    note={money?.listed ? `${why}, so you did not pay this. It is what the tokens cost at the public price of ${like.length ? AND.format(like) : "the same model"}.${u.valued < u.metered ? ` Based on ${num(u.valued)} of ${num(u.metered)} requests.` : ""}` : money ? `${BASIS}.` : why ? `${why}, so there is no price per token.` : "No list price is known for these models."} /></Beside>;
}
const WHY_FREE: Record<Billing, string> = { own: "Runs on your own hardware", plan: "Covered by a plan", list: "" };

const following = (n: number) => (n === 1 ? "the next request" : `the next ${num(n)} requests`);

/** Whether shrinking paid off for one request. Nothing is said about a chat that is still too short to shrink. */
function verdictOn(e: ActivityEvent): Verdict | null {
  if (e.error || (e.status ?? 0) >= 400) return null;
  const { now, full } = moneyIn(e.cost) ?? { now: e.after ?? 0, full: e.before ?? 0 };
  if (e.afresh) {
    // That is part of every shrink, so it is judged together with the requests it was for.
    const { requests, saved, paidBack, over } = e.afresh;
    const amount = inOneUnit(now, full);
    const once = `After a shrink the provider reads the chat afresh once. That cost ${amount(now - full)} more here`;
    if (paidBack) return { good: true, icon: Check, text: `First after a shrink, paid back by ${following(paidBack)}`, why: `${once}, and ${following(requests)} cost ${amount(saved)} less.` };
    if (over) return { good: false, icon: ArrowUp, text: "This shrink cost more than it saved", why: `${once}, and ${requests ? `the ${requests === 1 ? "one request" : `${num(requests)} requests`} before the next shrink cost only ${amount(saved)} less` : "the chat was shrunk again right after"}.` };
    return { good: null, icon: RefreshCw, text: "First after a shrink, so it costs more once", why: `${once}${requests ? `, and ${following(requests)} made up for ${amount(saved)} of it` : ". The ones that follow cost less"}.` };
  }
  const less = full ? 1 - now / full : 0;
  if (less >= 0.005) return { good: true, icon: ArrowDown, text: `${pct(less)} less than without shrinking` };
  if (e.compacted || !e.start || (e.after ?? 0) <= e.start) return null;
  if (e.early) return { good: null, icon: Hourglass, text: "Not shrunk yet, to save you money", why: "After a shrink the model reads the chat afresh once. This chat is too new to earn that back." };
  if (e.shrinking) return { good: null, icon: Hourglass, text: "Sent in full while it was being shrunk", why: "Shrinking runs in the background, so the chat does not wait for it." };
  return { good: false, icon: TriangleAlert, text: "Sent in full, past the point where it shrinks" };
}

export function ActivityPreview({ event: e, name }: { event: ActivityEvent; name: string }) {
  const { list } = useContext(Providers);
  const [after, saved] = [e.after ?? 0, savedIn(e)];
  const billing = list.find((p) => p.id === e.provider)?.billing ?? "list";
  const rows: Rows = [];
  if (e.usage) rows.push(["Input the provider counted", num(e.usage.input)], ["From cache", num(e.usage.cached)], ["Reply", num(e.usage.output)]);
  const money = moneyIn(e.cost);
  const amount = inOneUnit(money?.now ?? 0, money?.full ?? 0);
  if (money) rows.push(["Without shrinking", amount(money.full)]);
  if (e.waited) rows.push(["Waited to be shrunk first", seconds(e.waited)]);
  const verdict = verdictOn(e);
  const basis = money ? `${money.listed ? `${WHY_FREE[billing]}, so you did not pay this. ` : ""}Estimate at ${e.cost!.source}'s prices.` : WHY_FREE[billing] && `${WHY_FREE[billing]}, so there is no price per token.`;
  return (
    <Beside fills={e.parts && <Fills title="What fills this request" parts={e.parts} start={e.start} window={e.window} rate={e.rate} />}>
      <div className="grid content-start gap-3">
      <Preview title={`${name} · ${e.model ?? ""}`} icon={<Logo id={e.provider} size={20} />} headline={money ? amount(money.now) : `${compact(after)} tokens`} period={!money ? "Sent with this request" : money.listed ? "What this request is worth at list price" : "Estimated cost of this request"} verdict={verdict} format={num} rows={rows}
        note={[verdict?.why, basis].filter(Boolean).join(" ")} />
      {saved > 0 && (
        <div className="grid gap-1">
          <div className="flex h-2.5 gap-[2px]" aria-hidden="true"><i className="rounded-l-[2px] rounded-r-[4px]" style={{ width: `${(after / (after + saved)) * 100}%`, background: "var(--sd-sent)" }} /><i className="flex-1 rounded-r-[4px]" style={{ background: "var(--sd-saved)" }} /></div>
          <p className="cb-faint flex justify-between text-xs"><span>{compact(after)} sent</span><span>About {compact(saved)} saved</span></p>
        </div>
      )}
      </div>
    </Beside>
  );
}
