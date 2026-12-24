import { ArrowUpRight, Check, CircleAlert, FileText, Power, RotateCw, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { eventText, Logo, Providers, takeFocus } from "./App";
import { api, ago, compact, isProblem, num, pct, tellApp, useLive, useLook, type ActivityEvent, type AppNotice, type OtherRoute, type Overview, type Provider } from "./api";
import { Count, Switch } from "./corbel";

/** The panel that opens from the tray icon: today's savings, the last few events and the main switch. */
export default function Tray() {
  const look = useLook();
  const { data, error, reload } = useLive<Overview>("overview?range=24h");
  const activity = useLive<{ events: ActivityEvent[] }>("activity");
  const providers = useLive<{ providers: Provider[]; others: OtherRoute[] }>("providers", 15000);
  const alert = useLive<{ notices: AppNotice[] }>("notices", 5000).data?.notices.filter((n) => n.kind !== "added" && !n.hidden).sort((a, b) => Number(a.kind === "question") - Number(b.kind === "question"))[0];
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => { const key = (e: KeyboardEvent) => { if (e.key === "Escape") tellApp("hide"); }; window.addEventListener("keydown", key); return () => window.removeEventListener("keydown", key); }, []);
  const known = [...(providers.data?.providers ?? []), ...(providers.data?.others ?? [])];
  const names = Object.fromEntries(known.map((p) => [p.id, p.name]));
  const down = error !== null;
  const t = data?.totals;
  const max = Math.max(1, ...(data?.series ?? []).map((s) => s.sent + s.saved));
  const toggle = async (on: boolean) => { try { await api("settings", "PUT", { compactionEnabled: on }); setProblem(null); await reload(); } catch (e) { setProblem((e as Error).message); } };
  const figures = [["Requests", t ? num(t.requests) : "—"], ["Cache hits", t?.cacheRate == null ? "—" : pct(t.cacheRate)], ["Chats shrunk", t ? num(t.compactions) : "—"]];
  return (
    <Providers.Provider value={{ list: known, dark: look.dark }}>
    <div tabIndex={-1} ref={takeFocus} style={{ outline: "none" }} data-theme={look.dark ? "dark" : "light"} data-palette={look.palette} className="cb relative isolate flex h-dvh w-full select-none flex-col gap-3 overflow-hidden p-4">
      <div className="cb-mesh pointer-events-none absolute inset-0 -z-10 overflow-hidden" aria-hidden="true"><i /><i /><i /></div>
      <header className="flex items-center gap-2.5">
        <img src="/app/icon.svg" alt="" className="h-9 w-9" />
        <div className="leading-tight"><b className="text-[15px] font-bold">ThriftyPiggy</b><p className="cb-muted flex items-center gap-1.5 text-xs" role="status"><i className={`h-1.5 w-1.5 rounded-full ${down ? "bg-[var(--cb-down)]" : "bg-[var(--cb-up)]"}`} aria-hidden="true" />{down ? "Gateway stopped" : data?.gateway.compacting ? "Shrinking a chat" : data ? "Gateway running" : "Connecting"}</p></div>
        <button type="button" className="cb-btn cb-btn-ghost cb-btn-sm ml-auto" style={{ width: 34, padding: 0 }} title={down ? "Start gateway" : "Restart gateway"} aria-label={down ? "Start gateway" : "Restart gateway"} onClick={() => tellApp("restart")}><RotateCw size={16} /></button>
        <button type="button" className="cb-btn cb-btn-ghost cb-btn-sm" style={{ width: 34, padding: 0 }} title="Quit app (gateway keeps running)" aria-label="Quit app, gateway keeps running" onClick={() => tellApp("quit")}><Power size={16} /></button>
      </header>
      <section className="cb-ocean grid gap-3 p-4" aria-label="Last 24 hours">
        <div className="flex items-end justify-between gap-3">
          <div><p className="cb-muted text-xs font-semibold">Input tokens saved, last 24 hours</p><p className="mt-1 text-[34px] font-semibold leading-none tracking-[-0.035em]">{t ? <Count value={t.saved} format={compact} duration={0.8} /> : "—"}</p></div>
          {t && t.saved > 0 && <span className="cb-delta" style={{ paddingLeft: 7 }}>{pct(t.percentSaved)} less</span>}
        </div>
        <div className="flex h-11 items-end gap-[2px]" role="img" aria-label="Input tokens per hour, sent and saved">
          {(data?.series ?? []).map((s) => <span key={s.at} className="flex h-full flex-1 flex-col justify-end gap-px">{s.saved > 0 && <i className="block rounded-t-[2px]" style={{ height: `${(s.saved / max) * 100}%`, background: "#8fe3c4" }} />}<i className="block rounded-t-[2px]" style={{ height: s.sent ? `max(2px, ${(s.sent / max) * 100}%)` : 2, background: "rgba(255,255,255,.28)" }} /></span>)}
        </div>
        <dl className="m-0 grid grid-cols-3 border-t border-[var(--cb-line)] pt-3">{figures.map(([k, v]) => <div key={k}><dt className="cb-muted text-[11px]">{k}</dt><dd className="m-0 text-[17px] font-semibold">{v}</dd></div>)}</dl>
      </section>
      {alert && <button type="button" className="cb-pane flex w-full items-center gap-2.5 px-4 py-2.5 text-left text-[12.5px]" onClick={() => tellApp("open", { view: alert.view })}>{alert.kind === "question" ? <FileText size={16} className="flex-none" aria-hidden="true" /> : <TriangleAlert size={16} className="flex-none text-[var(--cb-warn)]" aria-hidden="true" />}<span className="min-w-0 flex-1"><b className="block truncate font-semibold">{alert.title}</b><span className="cb-faint block truncate text-[11.5px]">{alert.text}</span></span><ArrowUpRight size={15} className="cb-faint flex-none" aria-hidden="true" /></button>}
      <section className="cb-pane min-h-0 flex-1 overflow-hidden px-4 py-3" aria-label="Recent activity">
        <h2 className="cb-muted mb-1 text-xs font-semibold">Recent</h2>
        <ul className="m-0 list-none p-0">
          {(activity.data?.events ?? []).slice(0, alert ? 2 : 3).map((e) => (
            <li key={e.id} className="flex items-center gap-2.5 border-t border-[var(--cb-line)] py-2 text-[12.5px] first:border-t-0">
              <Logo id={e.provider} size={24} />
              <span className="min-w-0 flex-1"><b className="block truncate font-semibold">{names[e.provider] ?? e.provider}{e.model ? ` · ${e.model}` : ""}</b><span className="cb-faint block truncate text-[11.5px]">{eventText(e)}</span></span>
              {isProblem(e) ? <CircleAlert size={15} className="flex-none text-[var(--cb-down)]" aria-label="Problem" /> : <Check size={15} className="flex-none text-[var(--cb-up)]" aria-hidden="true" />}
              <span className="cb-faint whitespace-nowrap text-[11.5px]">{ago(e.at)}</span>
            </li>
          ))}
          {activity.data?.events.length === 0 && <li className="cb-faint py-5 text-center text-[12.5px]">Nothing yet</li>}
        </ul>
      </section>
      <div className="cb-pane flex items-center justify-between px-4 py-2.5"><span className="grid"><b className="text-[13px] font-semibold">Shrink long chats</b><small className="cb-faint text-[11.5px]">{problem ?? (data && !data.gateway.scaledownKeyConfigured ? "Needs a ScaleDown key" : "For all providers")}</small></span><Switch label="Shrink long chats" on={data?.gateway.compactionEnabled ?? false} onChange={(on) => void toggle(on)} /></div>
      <button type="button" className="cb-btn cb-btn-ink w-full flex-none" onClick={() => tellApp("open", { view: "overview" })}>Open dashboard<ArrowUpRight size={16} aria-hidden="true" /></button>
    </div>
    </Providers.Provider>
  );
}
