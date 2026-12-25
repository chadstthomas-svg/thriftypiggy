import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Check, Clock, Plus, X } from "lucide-react";
import { Row, SetCard, Switch } from "./corbel";
import { Logo } from "./App";
import { api, compact, useLive, usd, type AutoInfo, type AutoModel, type GatewaySettings } from "./api";

type Toast = (text: string, bad?: boolean) => void;
type Kind = "quick" | "work";
const KINDS: { id: Kind; title: string; sub: string }[] = [
  { id: "quick", title: "Quick things", sub: "Questions, short chats until a file is changed, titles, web pages, and helpers that only read." },
  { id: "work", title: "Real work", sub: "Chats that change files, long chats, and helpers that write." },
];
const PAID: Record<AutoModel["billing"], string> = { own: "your machine", plan: "your plan", list: "paid by use" };
const providerOf = (id: string) => id.slice(0, id.indexOf("|"));
const modelOf = (id: string) => id.slice(id.indexOf("|") + 1);

/** The models for one kind of request, first to last, with what is against each right now. */
function Staircase({ i, kind, data, onSet, onWake }: { i: number; kind: (typeof KINDS)[number]; data: AutoInfo; onSet: (ids: string[]) => void; onWake: (provider: string) => void }) {
  const steps = data[kind.id];
  const ids = steps.map((step) => step.id);
  const others = data.models.filter((model) => !ids.includes(model.id));
  const move = (from: number, to: number) => { const next = [...ids]; next.splice(to, 0, ...next.splice(from, 1)); onSet(next); };
  return (
    <SetCard i={i} title={kind.title} sub={kind.sub}>
      {steps.length === 0 && <p className="cb-muted text-[13.5px]">Nobody is asked yet. Add a model below.</p>}
      <ol className="grid gap-2">
        {steps.map((step, at) => {
          const model = data.models.find((one) => one.id === step.id);
          const name = `${model?.provider ?? providerOf(step.id)}, ${modelOf(step.id)}`;
          return (
            <li key={step.id} className="flex items-center gap-3 rounded-2xl bg-[var(--cb-well)] px-3 py-2.5">
              <span className="cb-faint w-4 flex-none text-center text-[12.5px] font-semibold" aria-hidden="true">{at + 1}</span>
              <Logo id={providerOf(step.id)} size={30} />
              <span className="min-w-0 flex-1">
                <b className="block truncate text-[13.5px] font-semibold">{modelOf(step.id)}</b>
                <span className="cb-muted flex items-center gap-1 text-[12.5px]">
                  {step.against ? <Clock size={13} className="flex-none text-[var(--cb-warn)]" aria-hidden="true" /> : <Check size={13} className="flex-none text-[var(--cb-up)]" aria-hidden="true" />}
                  <span className="min-w-0 break-words">{model?.provider ?? providerOf(step.id)}, {step.against || (step.billing ? PAID[step.billing] : "ready")}</span>
                </span>
              </span>
              {step.until !== null && <button type="button" className="cb-btn cb-btn-sm" onClick={() => onWake(providerOf(step.id))}>Try now<span className="sr-only"> {name}</span></button>}
              <span className="flex flex-none">
                <button type="button" className="cb-btn cb-btn-ghost cb-btn-sm" style={{ padding: "0 8px" }} disabled={at === 0} onClick={() => move(at, at - 1)} aria-label={`Ask ${name} earlier`}><ArrowUp size={15} aria-hidden="true" /></button>
                <button type="button" className="cb-btn cb-btn-ghost cb-btn-sm" style={{ padding: "0 8px" }} disabled={at === steps.length - 1} onClick={() => move(at, at + 1)} aria-label={`Ask ${name} later`}><ArrowDown size={15} aria-hidden="true" /></button>
                <button type="button" className="cb-btn cb-btn-ghost cb-btn-sm" style={{ padding: "0 8px" }} onClick={() => onSet(ids.filter((id) => id !== step.id))} aria-label={`Take ${name} out`}><X size={15} aria-hidden="true" /></button>
              </span>
            </li>
          );
        })}
      </ol>
      {others.length > 0 && (
        <label className="flex items-center gap-2.5">
          <Plus size={16} className="cb-faint flex-none" aria-hidden="true" /><span className="sr-only">Add a model to {kind.title}</span>
          <select className="cb-input min-w-0 flex-1" style={{ height: 36, fontSize: 13 }} value="" onChange={(e) => { if (e.target.value) onSet([...ids, e.target.value]); }}>
            <option value="">Add a model</option>
            {others.map((model) => <option key={model.id} value={model.id}>{model.model} ({model.provider}, {PAID[model.billing]})</option>)}
          </select>
        </label>
      )}
    </SetCard>
  );
}

/** A number that is saved when the field is left. Empty means no limit. */
function Most({ label, value, unit, onSave }: { label: string; value: number | null; unit: "$" | "tokens"; onSave: (value: number | null) => void }) {
  const [draft, setDraft] = useState(value === null ? "" : String(value));
  useEffect(() => setDraft(value === null ? "" : String(value)), [value]);
  const save = () => {
    const next = draft.trim() === "" ? null : Number(draft.replace(",", "."));
    if (next !== null && !(next >= 0)) return setDraft(value === null ? "" : String(value));
    if (next !== value) onSave(next);
  };
  return (
    <span className="flex items-center gap-1.5 text-[13px]">
      {unit === "$" && <span className="cb-muted" aria-hidden="true">$</span>}
      <input className="cb-input text-right" style={{ width: unit === "$" ? 76 : 116, height: 34, fontSize: 13 }} inputMode="decimal" aria-label={`${label}, most in a day in ${unit === "$" ? "dollars" : "tokens"}`} placeholder="No limit" value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={save} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
      {unit === "tokens" && <span className="cb-muted" aria-hidden="true">tokens</span>}
    </span>
  );
}

function Limits({ data, onSet }: { data: AutoInfo; onSet: (limits: AutoInfo["limits"]) => void }) {
  const ids = [...new Set([...data.work, ...data.quick].map((step) => step.id))];
  const paid = Object.values(data.used).reduce((sum, one) => sum + (one.dollars ?? 0), 0);
  const setModel = (id: string, most: number | null) => { const { [id]: _old, ...rest } = data.limits.models; onSet({ ...data.limits, models: most === null ? rest : { ...rest, [id]: most } }); };
  return (
    <SetCard i={3} title="Limits for a day" sub="Everything you use counts, but only Auto stops. A model you pick by name always answers. The count starts again at midnight.">
      <Row title="All paid models together" desc={`${usd(paid)} today`}><Most label="All paid models together" unit="$" value={data.limits.total} onSave={(total) => onSet({ ...data.limits, total })} /></Row>
      {ids.map((id) => {
        const model = data.models.find((one) => one.id === id);
        const used = data.used[id];
        const byUse = model?.billing === "list";
        return <Row key={id} title={modelOf(id)} desc={byUse ? `${usd(used?.dollars ?? 0)} today` : `${compact(used?.tokens ?? 0)} tokens today, nothing to pay`}><Most label={modelOf(id)} unit={byUse ? "$" : "tokens"} value={data.limits.models[id] ?? null} onSave={(most) => setModel(id, most)} /></Row>;
      })}
    </SetCard>
  );
}

export function AutoView({ toast }: { toast: Toast }) {
  const { data, error, reload } = useLive<AutoInfo>("auto", 5000);
  const [busy, setBusy] = useState(false);
  if (!data) return <div className="cb-pane p-10 text-center text-[13.5px]">{error ?? "Loading…"}</div>;
  const act = async (work: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try { await work(); toast(done); } catch (problem) { toast((problem as Error).message, true); }
    await reload();
    setBusy(false);
  };
  const save = (changes: Partial<GatewaySettings>) => act(() => api("settings", "PUT", changes), "Saved");
  const setSteps = (kind: Kind, ids: string[]) => save({ autoSteps: { quick: data.quick.map((step) => step.id), work: data.work.map((step) => step.id), [kind]: ids } });
  return (
    <div className="grid gap-4">
      <SetCard i={0} title="Auto in ZCode" sub="One model in ZCode's list. It asks the first model below that is free, and goes on to the next when a plan is used up, a provider has problems or a limit is reached.">
        <Row title="Offer Auto in ZCode" desc={data.on ? "Pick Auto under ThriftyPiggy in ZCode's model list. If it is not there yet, restart ZCode" : "Adds one entry to ZCode's model list. Your other models stay as they are"}><Switch label="Offer Auto in ZCode" on={data.on} busy={busy} onChange={(on) => void act(() => api("auto", "PUT", { on }), on ? "Auto is in ZCode's list" : "Auto is out of ZCode's list")} /></Row>
        <Row title="Helpers with a model of their own" desc="They keep it. Auto also leaves a machine of yours alone while one of them is using it"><span className="cb-muted text-[12.5px] font-semibold">Always</span></Row>
      </SetCard>
      {(data.on || data.quick.length + data.work.length > 0) && <>
        <div className="grid items-start gap-4 lg:grid-cols-2">
          {KINDS.map((kind, at) => <Staircase key={kind.id} i={at + 1} kind={kind} data={data} onSet={(ids) => void setSteps(kind.id, ids)} onWake={(provider) => void act(() => api("auto/wake", "POST", { provider }), "It is asked again from the next message on")} />)}
        </div>
        <Limits data={data} onSet={(autoLimits) => void save({ autoLimits })} />
        <p className="cb-faint text-[12.5px]">A chat on Auto may go to every model in these lists, so take out those that should not see your chats. Some plans allow use in coding tools only; ThriftyPiggy starts with the plans whose terms it knows. A chat changes its model only between your messages, or when one fails.</p>
      </>}
    </div>
  );
}
