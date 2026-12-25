import { useState } from "react";
import { motion } from "motion/react";
import { EXPO, InfoDot, Segmented } from "./corbel";
import { compact, num, usd, type Overview, type Range, type Slot } from "./api";

const slotLabel = (slot: Slot, unit: "hour" | "day", range: Range) => {
  const date = new Date(slot.at);
  if (unit === "hour") return date.toLocaleTimeString("en-US", { hour: "numeric" });
  return range === "7d" ? date.toLocaleDateString("en-US", { weekday: "short" }) : date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
};
export const slotTitle = (slot: { at: number }, unit: "hour" | "day") =>
  new Date(slot.at).toLocaleString("en-US", unit === "hour" ? { weekday: "short", hour: "numeric" } : { weekday: "short", month: "short", day: "numeric" });

const niceMax = (value: number) => {
  if (value <= 0) return 4;
  const power = 10 ** Math.floor(Math.log10(value));
  return ([1, 2, 4, 6, 8, 10].find((step) => step * power >= value) ?? 10) * power;
};

const Key = ({ color, label }: { color: string; label: string }) => (
  <span className="cb-muted inline-flex items-center gap-1.5 text-xs font-semibold"><i className="h-2.5 w-2.5 rounded-[3px]" style={{ background: color }} aria-hidden="true" />{label}</span>
);

/** Input tokens per hour or day: what went to the provider, and what the gateway held back on top of it. */
export function TokenChart({ data }: { data: Overview }) {
  const [mode, setMode] = useState<"chart" | "table">("chart");
  const [hot, setHot] = useState<number | null>(null);
  const { series, unit, range } = data;
  const max = niceMax(Math.max(...series.map((s) => s.sent + s.saved)));
  const every = range === "7d" ? 1 : range === "24h" ? 4 : 5;
  const active = hot === null ? null : series[hot];
  const empty = series.every((s) => s.sent + s.saved === 0);
  return (
    <>
      <header className="mb-3.5 flex min-h-8 flex-wrap items-center gap-x-4 gap-y-2">
        <h2 className="flex items-center gap-1.5 text-[15px] font-semibold">Input tokens <InfoDot text="Estimated from the size of each request. A full bar is what ZCode asked to send; the green part never left this PC's gateway for the provider." /></h2>
        <Key color="var(--sd-saved)" label="Saved" /><Key color="var(--sd-sent)" label="Sent" />
        <div className="ml-auto"><Segmented small label="View" items={[{ id: "chart", label: "Chart" }, { id: "table", label: "Table" }]} value={mode} onChange={setMode} /></div>
      </header>
      {mode === "table" ? (
        <div className="cb-scroll max-h-[266px] overflow-y-auto" tabIndex={0} aria-label="Input tokens table">
          <table className="text-left text-[13px]">
            <thead className="cb-faint text-xs"><tr><th className="py-1.5 font-semibold">{unit === "hour" ? "Hour" : "Day"}</th><th className="text-right font-semibold">Requests</th><th className="text-right font-semibold">Sent</th><th className="pr-2 text-right font-semibold">Saved</th></tr></thead>
            <tbody>{series.toReversed().map((s) => <tr key={s.at} className="border-t border-[var(--cb-line)]"><td className="py-1.5">{slotTitle(s, unit)}</td><td className="text-right">{num(s.requests)}</td><td className="text-right">{num(s.sent)}</td><td className="pr-2 text-right">{num(s.saved)}</td></tr>)}</tbody>
          </table>
        </div>
      ) : (
        <div className="relative pb-7">
          <div className="relative h-[238px]">
            <div className="absolute inset-0 flex flex-col justify-between" aria-hidden="true">
              {[4, 3, 2, 1, 0].map((i) => (
                <div key={i} className="relative h-0 pl-12"><i className="block border-t border-[var(--cb-line)]" /><span className="cb-faint absolute -top-2 left-0 w-10 text-right text-[11px]">{empty ? (i === 0 ? "0" : "") : compact((max * i) / 4)}</span></div>
              ))}
            </div>
            <div role="group" aria-label="Input tokens over time" className="absolute inset-y-0 left-12 right-0 grid" style={{ gridTemplateColumns: `repeat(${series.length}, minmax(0, 1fr))` }} onPointerLeave={() => setHot(null)}>
              {series.map((s, i) => {
                const both = s.sent > 0 && s.saved > 0;
                return (
                  <button
                    key={s.at} type="button" tabIndex={i === (hot ?? series.length - 1) ? 0 : -1}
                    aria-label={`${slotTitle(s, unit)}: ${num(s.sent)} sent, ${num(s.saved)} saved, ${num(s.requests)} requests`}
                    onPointerEnter={() => setHot(i)} onFocus={() => setHot(i)} onBlur={() => setHot(null)}
                    onKeyDown={(e) => {
                      const next = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : -1;
                      if (next >= 0 && next < series.length) { e.preventDefault(); (e.currentTarget.parentElement?.children[next] as HTMLElement).focus(); }
                    }}
                    className={`relative flex h-full flex-col items-center justify-end rounded-lg transition-colors focus-visible:outline-offset-[-2px] ${hot === i ? "bg-[var(--cb-well)]" : ""}`}
                  >
                    <motion.span className="w-[min(24px,64%)] rounded-t-[4px]" style={{ background: "var(--sd-saved)", marginBottom: both ? 2 : 0 }} initial={{ height: 0 }} animate={{ height: `${(s.saved / max) * 100}%` }} transition={{ duration: 0.8, ease: EXPO }} />
                    <motion.span className={`w-[min(24px,64%)] ${s.saved > 0 ? "" : "rounded-t-[4px]"}`} style={{ background: "var(--sd-sent)" }} initial={{ height: 0 }} animate={{ height: `${(s.sent / max) * 100}%` }} transition={{ duration: 0.8, ease: EXPO }} />
                    {(range === "7d" || (series.length - 1 - i) % every === 0) && <span className={`absolute -bottom-[25px] whitespace-nowrap text-[11px] ${hot === i ? "font-semibold" : "cb-faint"}`}>{slotLabel(s, unit, range)}</span>}
                  </button>
                );
              })}
            </div>
            {empty && <p className="cb-faint pointer-events-none absolute inset-0 left-12 grid place-content-center text-center text-[13px]">No requests in this period yet.<br />Send a message in ZCode and it will show up here.</p>}
            {active && hot !== null && !empty && (
              <div className="cb-tip pointer-events-none absolute z-[3] min-w-[176px] rounded-xl px-3 py-2.5 text-xs" aria-hidden="true"
                style={{ left: `calc(48px + (100% - 48px) * ${(hot + 0.5) / series.length})`, top: -6, transform: hot < series.length / 2 ? "translateX(16px)" : "translateX(calc(-100% - 16px))" }}>
                <p className="mb-1.5 font-semibold">{slotTitle(active, unit)}</p>
                <dl className="m-0 grid gap-1">
                  {([["Saved", num(active.saved)], ["Sent", num(active.sent)], ["Requests", num(active.requests)], ...(active.priced ? [["Est. cost", usd(active.paid)], ["Est. saving", usd(active.moneySaved)]] : []), ...(active.valued ? [["Saving at list price", usd(active.worthSaved)]] : [])] as [string, string][]).map(([k, v]) => <div key={k} className="flex justify-between gap-5"><dt className="opacity-70">{k}</dt><dd className="m-0 font-semibold">{v}</dd></div>)}
                </dl>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const PARTS = ["12–4 am", "4–8 am", "8 am–12", "12–4 pm", "4–8 pm", "8 pm–12"];
export function UsageHeat({ heat }: { heat: number[][] }) {
  const max = Math.max(...heat.flat());
  const [hot, setHot] = useState<[number, number] | null>(null);
  const level = (v: number) => (v <= 0 ? 0 : Math.max(1, Math.ceil((v / max) * 4)));
  return (
    <>
      <header className="mb-3.5 flex min-h-8 items-center gap-2.5">
        <h2 className="flex items-center gap-1.5 text-[15px] font-semibold">When you use it <InfoDot text="Requests by weekday and time, last 4 weeks." /></h2>
        <p className="cb-faint ml-auto text-xs" aria-live="polite">{hot ? <><b className="font-semibold text-[var(--cb-text)]">{num(heat[hot[0]]![hot[1]]!)} requests</b> · {DAYS[hot[1]]}, {PARTS[hot[0]]}</> : "Last 4 weeks"}</p>
      </header>
      <table className="table-fixed text-[11px]" onPointerLeave={() => setHot(null)} style={{ borderCollapse: "separate", borderSpacing: 5 }}>
        <thead><tr><th className="w-[62px]"><span className="sr-only">Time</span></th>{DAYS.map((d) => <th key={d} className="cb-faint font-medium">{d}</th>)}</tr></thead>
        <tbody>
          {heat.map((row, r) => (
            <tr key={r}><th className="cb-faint whitespace-nowrap text-left font-medium">{PARTS[r]}</th>
              {row.map((v, c) => (
                <td key={c} className="h-[30px] rounded-[9px] p-0 transition-shadow" onPointerEnter={() => setHot([r, c])}
                  style={{ background: `var(--cb-heat-${level(v)})`, boxShadow: hot?.[0] === r && hot[1] === c ? "0 0 0 2px var(--cb-surface),0 0 0 3.5px var(--cb-primary)" : undefined }}><span className="sr-only">{v}</span></td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
