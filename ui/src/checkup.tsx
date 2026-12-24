import { useState } from "react";
import { Check, CircleAlert, Copy, Info, TriangleAlert } from "lucide-react";
import { SetCard } from "./corbel";
import { api, type Checkup, type Finding } from "./api";

const ICON = { ok: Check, info: Info, warn: TriangleAlert, bad: CircleAlert };
const INK = { ok: "text-[var(--cb-up)]", info: "cb-muted", warn: "text-[var(--cb-warn)]", bad: "text-[var(--cb-down)]" };
const WORD = { ok: "Fine", info: "Note", warn: "Warning", bad: "Problem" };
const WORST = { bad: 0, warn: 1, info: 2, ok: 3 };

export function CheckCard({ i, toast, go }: { i: number; toast: (text: string, bad?: boolean) => void; go: (view: string) => void }) {
  const [data, setData] = useState<Checkup | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => { setBusy(true); try { setData(await api<Checkup>("checkup", "POST", {})); } catch (problem) { toast((problem as Error).message, true); } setBusy(false); };
  const fix = async ({ view, method, path, body }: NonNullable<Finding["fix"]>) => {
    if (view) return go(view);
    try { await api(path!, method, body); toast("Done"); } catch (problem) { toast((problem as Error).message, true); }
    return run();
  };
  const copy = async () => { try { await navigator.clipboard.writeText(data!.report); toast("Report copied"); } catch { toast("Windows did not allow copying. Select the text instead.", true); } };
  const wrong = data?.results.filter((item) => item.state === "bad" || item.state === "warn").length ?? 0;
  return (
    <SetCard i={i} title="Something not working?" sub="Looks at the gateway, your ScaleDown key, every connected app and its last request." action={<button type="button" className={`cb-btn cb-btn-sm ${data ? "" : "cb-btn-ink"}`} disabled={busy} onClick={() => void run()}>{busy ? "Checking…" : data ? "Check again" : "Check for problems"}</button>}>
      {data && <>
        <p className="text-[13.5px] font-semibold" role="status">{wrong ? `${wrong} ${wrong === 1 ? "thing needs" : "things need"} a look` : "No problems found"}</p>
        <ul className="m-0 grid list-none gap-3 p-0">
          {data.results.toSorted((a, b) => WORST[a.state] - WORST[b.state]).map((item, index) => {
            const Icon = ICON[item.state];
            return (
              <li key={index} className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-[var(--cb-line)] pt-3 text-[13px] first:border-0 first:pt-0">
                <Icon size={16} className={`flex-none ${INK[item.state]}`} aria-label={WORD[item.state]} />
                <span className="min-w-0 flex-1 basis-[240px]"><b className="block font-semibold">{item.title}</b><span className="cb-muted break-words">{item.text}</span></span>
                {item.fix && <button type="button" className="cb-btn cb-btn-sm" disabled={busy} onClick={() => void fix(item.fix!)}>{item.fix.label}</button>}
              </li>
            );
          })}
        </ul>
        <details className="text-[13px]">
          <summary className="cb-muted cursor-pointer font-semibold">Report for a bug report</summary>
          <div className="mt-3 grid gap-3">
            <p className="cb-muted">It has no chats, keys, addresses or names of your own. This is all of it:</p>
            <pre tabIndex={0} aria-label="Report" className="cb-scroll cb-well m-0 max-h-[300px] overflow-auto rounded-[14px] px-4 py-3 text-xs leading-relaxed">{data.report}</pre>
            <span><button type="button" className="cb-btn cb-btn-sm" onClick={() => void copy()}><Copy size={14} aria-hidden="true" />Copy report</button></span>
          </div>
        </details>
      </>}
    </SetCard>
  );
}
