import { useState, type KeyboardEvent, type PointerEvent } from "react";
import { compact, inOneUnit, num } from "../src/api";
import { Segmented, useSize } from "../src/corbel";

export interface Step { full: number; sent: number; shrunk: boolean; costFull: number; cost: number }

const niceMax = (value: number) => {
  const power = 10 ** Math.floor(Math.log10(value));
  return ([1, 1.5, 2, 3, 4, 5, 6, 8, 10].find((step) => step * power >= value) ?? 10) * power;
};
const LEFT = 46, TOP = 12, BOTTOM = 26, HEIGHT = matchMedia("(min-width: 1024px)").matches ? 410 : 300;

/** The size of every request of one chat, with and without the app. */
export function SizeChart({ steps, dearer }: { steps: Step[]; dearer: { above: number; times: number } | null }) {
  const [ref, { w }] = useSize<HTMLDivElement>();
  const [hot, setHot] = useState<number | null>(null);
  const [mode, setMode] = useState<"chart" | "table">("chart");
  const max = niceMax(steps.at(-1)!.full * 1.04);
  const right = w < 520 ? 12 : 128;
  const x = (i: number) => LEFT + ((w - LEFT - right) * i) / Math.max(1, steps.length - 1);
  const y = (value: number) => TOP + (HEIGHT - TOP - BOTTOM) * (1 - value / max);
  const line = (key: "full" | "sent") => steps.map((step, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(step[key]).toFixed(1)}`).join("");
  const active = hot === null ? null : steps[hot]!;
  const amount = inOneUnit(active?.costFull ?? 0, active?.cost ?? 0);
  const point = (e: PointerEvent) => {
    const at = e.clientX - e.currentTarget.getBoundingClientRect().left;
    setHot(Math.max(0, Math.min(steps.length - 1, Math.round(((at - LEFT) / (w - LEFT - right)) * (steps.length - 1)))));
  };
  const onKey = (e: KeyboardEvent) => {
    const by = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!by) return;
    e.preventDefault();
    setHot(Math.max(0, Math.min(steps.length - 1, (hot ?? (by > 0 ? -1 : steps.length)) + by)));
  };
  const last = steps.at(-1)!;
  const same = last.full === last.sent && steps.every((step) => step.full === step.sent);
  const apart = Math.abs(y(last.full) - y(last.sent)) > 34;
  const marks = [0, 0.25, 0.5, 0.75, 1].map((share) => Math.round(share * (steps.length - 1)));
  return (
    <section className="cb-pane p-5" aria-label="Size of each request">
      <header className="mb-3 flex min-h-8 flex-wrap items-center gap-x-4 gap-y-2">
        <h3 className="text-[15px] font-semibold">Size of each request in one chat</h3>
        <span className="cb-muted inline-flex items-center gap-1.5 text-xs font-semibold"><i className="h-[3px] w-4 rounded-full bg-[var(--sd-p1)]" aria-hidden="true" />Without</span>
        <span className="cb-muted inline-flex items-center gap-1.5 text-xs font-semibold"><i className="h-[3px] w-4 rounded-full bg-[var(--sd-saved)]" aria-hidden="true" />With ThriftyPiggy</span>
        <div className="ml-auto"><Segmented small label="View" items={[{ id: "chart", label: "Chart" }, { id: "table", label: "Table" }]} value={mode} onChange={setMode} /></div>
      </header>
      {mode === "table" ? (
        <div className="cb-scroll overflow-y-auto" style={{ height: HEIGHT }} tabIndex={0} aria-label="Size of each request, as a table">
          <table className="text-left text-[13px]">
            <thead className="cb-faint text-xs"><tr><th className="py-1.5 font-semibold">Request</th><th className="text-right font-semibold">Without</th><th className="text-right font-semibold">With</th><th className="pr-2 text-right font-semibold">Saved</th></tr></thead>
            <tbody>{steps.map((step, i) => (i % 10 === 9 || i === 0 || i === steps.length - 1) && <tr key={i} className="border-t border-[var(--cb-line)]"><td className="py-1.5">{i + 1}</td><td className="text-right">{num(step.full)}</td><td className="text-right">{num(step.sent)}</td><td className="pr-2 text-right">{num(step.full - step.sent)}</td></tr>)}</tbody>
          </table>
        </div>
      ) : (
        <div ref={ref} className="relative touch-pan-y rounded-lg" style={{ height: HEIGHT }} tabIndex={0} role="img" onKeyDown={onKey} onPointerMove={point} onPointerDown={point} onPointerLeave={() => setHot(null)} onBlur={() => setHot(null)}
          aria-label={`Without ThriftyPiggy the last request has ${num(last.full)} tokens, with it ${num(last.sent)}. Use the arrow keys to read single requests.`}>
          {w > 0 && (
            <svg width={w} height={HEIGHT} aria-hidden="true" className="block overflow-visible">
              {[0, 0.25, 0.5, 0.75, 1].map((share) => <g key={share}><line x1={LEFT} x2={w - right} y1={y(max * share)} y2={y(max * share)} stroke="var(--cb-line)" /><text x={LEFT - 8} y={y(max * share) + 4} textAnchor="end" fontSize="11" fill="var(--cb-faint)">{compact(max * share)}</text></g>)}
              {marks.map((i) => <text key={i} x={x(i)} y={HEIGHT - 6} textAnchor="middle" fontSize="11" fill="var(--cb-faint)">{i + 1}</text>)}
              {dearer && dearer.above < max && <g><line x1={LEFT} x2={w - right} y1={y(dearer.above)} y2={y(dearer.above)} stroke="var(--cb-warn)" strokeDasharray="4 4" /><text x={LEFT + 8} y={y(dearer.above) - 7} fontSize="11.5" fontWeight="600" fill="var(--cb-warn)">{dearer.times}× the price above {compact(dearer.above)}</text></g>}
              <path d={line("full")} fill="none" stroke="var(--sd-p1)" strokeWidth="2" strokeLinejoin="round" />
              <path d={line("sent")} fill="none" stroke="var(--sd-saved)" strokeWidth="2.5" strokeLinejoin="round" />
              {right > 100 && !same && apart && <><text x={w - right + 10} y={y(last.full) + 4} fontSize="12" fontWeight="600" fill="var(--cb-text)">Without</text><text x={w - right + 10} y={y(last.sent) + 4} fontSize="12" fontWeight="600" fill="var(--cb-text)">With ThriftyPiggy</text></>}
              {active && hot !== null && <g><line x1={x(hot)} x2={x(hot)} y1={TOP} y2={HEIGHT - BOTTOM} stroke="var(--cb-line-2)" />{(["full", "sent"] as const).map((key) => <circle key={key} cx={x(hot)} cy={y(active[key])} r="5" fill={key === "full" ? "var(--sd-p1)" : "var(--sd-saved)"} stroke="var(--cb-float)" strokeWidth="2" />)}</g>}
            </svg>
          )}
          {active && hot !== null && (
            <div className="cb-tip pointer-events-none absolute z-[3] min-w-[184px] rounded-xl px-3 py-2.5 text-xs" style={{ left: x(hot), top: 0, transform: hot < steps.length / 2 ? "translateX(14px)" : "translateX(calc(-100% - 14px))" }}>
              <p className="mb-1.5 font-semibold">Request {hot + 1}{active.shrunk ? ", just shrunk" : ""}</p>
              <dl className="m-0 grid gap-1">{([["Without", `${num(active.full)} · ${amount(active.costFull)}`], ["With", `${num(active.sent)} · ${amount(active.cost)}`]] as const).map(([k, v]) => <div key={k} className="flex justify-between gap-5"><dt className="opacity-75">{k}</dt><dd className="m-0 font-semibold">{v}</dd></div>)}</dl>
            </div>
          )}
        </div>
      )}
      <p className="cb-faint mt-2 text-xs">Requests in one chat, from left to right. Every tool call an AI app makes is a request of its own.</p>
    </section>
  );
}
