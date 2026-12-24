import { useState } from "react";
import { Check, CircleAlert, Copy, Plus, Trash2, TriangleAlert } from "lucide-react";
import { Field, Land, Row, Segmented, SetCard, Switch } from "./corbel";
import { Logo } from "./App";
import { ago, api, useLive, type AppsInfo, type ConnectedApp, type LastRequest, type Link, type TestResult } from "./api";

type Toast = (text: string, bad?: boolean) => void;
const useCopy = (toast: Toast) => async (text: string, what: string) => {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { toast("Windows did not allow copying. Select the text instead.", true); }
};
const host = (url: string | null) => { try { return new URL(url!).host; } catch { return "its provider"; } };
const failed = (last: LastRequest) => (last.error ? last.error !== "cancelled" : (last.status ?? 0) >= 400);

function Last({ last, waiting }: { last: LastRequest | null; waiting: string }) {
  if (!last) return <>{waiting}</>;
  const bad = failed(last);
  return <span className="inline-flex items-center gap-1">{bad ? <CircleAlert size={13} className="text-[var(--cb-down)]" aria-hidden="true" /> : <Check size={13} className="text-[var(--cb-up)]" aria-hidden="true" />}{bad ? "Last request failed" : "Last request worked"} {ago(last.at)}</span>;
}

/** Connecting, disconnecting and the document tool of one app, for the Apps page and the first-run guide. */
export function useAppActions(app: ConnectedApp, reload: () => Promise<void>, toast: Toast) {
  const [busy, setBusy] = useState(false);
  const [question, setQuestion] = useState<"ask" | "plan" | null>(null);
  const act = async (work: () => Promise<string>) => {
    setBusy(true);
    try { toast(await work()); } catch (problem) { toast((problem as Error).message, true); }
    await reload();
    setBusy(false);
  };
  const connect = (ownKey: boolean) => act(async () => { await api(`apps/${app.id}/connect`, "POST", { ownKey }); setQuestion(null); return app.id === "zcode" ? "Saved. If ZCode does not follow, restart it." : `Connected. ${app.again}`; });
  const disconnect = () => act(async () => {
    const { left } = await api<{ left: number }>(`apps/${app.id}/disconnect`, "POST", {});
    return left ? "Disconnected. An address that was changed since was left as it is." : app.id === "zcode" ? "Saved. If ZCode does not follow, restart it." : `Disconnected. ${app.name} has its own settings back.`;
  });
  const setTool = (on: boolean) => act(async () => { await api(`apps/${app.id}/tool`, "PUT", { on }); setQuestion(null); return on ? `Added. ${app.id === "zcode" ? "New ZCode chats can use it." : app.again}` : `Removed from ${app.name}`; });
  /** Connects, after asking how someone signs in where that decides what is possible. */
  const start = () => { if (app.route?.ask) setQuestion("ask"); else void connect(false); };
  return { busy, question, setQuestion, connect, disconnect, setTool, start };
}

export function SignInQuestion({ app, actions, offerTool = false }: { app: ConnectedApp; actions: ReturnType<typeof useAppActions>; offerTool?: boolean }) {
  const { busy, question, setQuestion, connect, setTool } = actions;
  if (!question || !app.route || app.route.on) return null;
  return (
    <div className="cb-well grid gap-3 rounded-[18px] px-4 py-3.5 text-[13.5px]" role="group" aria-label={`How you sign in to ${app.name}`}>
      {question === "ask" ? <>
        <p className="font-semibold">How do you sign in to {app.name}?</p>
        <span className="flex flex-wrap gap-2">
          <button type="button" className="cb-btn cb-btn-sm" disabled={busy} onClick={() => void connect(true)}>With an {app.key}</button>
          <button type="button" className="cb-btn cb-btn-sm" disabled={busy} onClick={() => { if (app.route!.routes.some((item) => !item.ask)) void connect(false); else setQuestion("plan"); }}>With my {app.plan}</button>
          <button type="button" className="cb-btn cb-btn-ghost cb-btn-sm" onClick={() => setQuestion(null)}>Cancel</button>
        </span>
      </> : <>
        <p>A {app.plan} may only be used by {app.name} itself, so its chats stay direct. The document tool {offerTool ? "works" : "below works"} with it.</p>
        {offerTool && <span><button type="button" className="cb-btn cb-btn-sm" disabled={busy} onClick={() => void setTool(true)}>Add document tool</button></span>}
      </>}
    </div>
  );
}

function AppCard({ app, i, documents, reload, go, toast }: { app: ConnectedApp; i: number; documents: boolean; reload: () => Promise<void>; go: (view: "providers") => void; toast: Toast }) {
  const actions = useAppActions(app, reload, toast);
  const { busy, setQuestion, connect, disconnect, setTool, start } = actions;
  const { route, tool } = app;
  const on = route?.routes.filter((item) => item.on) ?? [];
  const places = [...new Set(on.map((item) => host(item.upstream)))];
  return (
    <Land i={i} className="cb-pane flex flex-col gap-4 p-5" label={app.name}>
      <header className="flex items-center gap-3">
        <Logo id={app.id} name={app.name} logo={app.logo} size={40} />
        <div className="min-w-0 flex-1"><h2 className="truncate text-[17px] font-semibold tracking-[-0.01em]">{app.name}</h2>
          <p className="cb-faint text-[12.5px]">{route?.on ? <Last last={app.last} waiting="Connected, waiting for its first request" /> : route ? "Not connected" : tool?.added ? "Has the document tool" : "Can use the document tool"}</p></div>
      </header>
      {route && <Row title="Shrink long chats" desc={!route.on ? `${app.name} talks to its provider directly` : app.id === "zcode" ? `${on.length} ${on.length === 1 ? "provider goes" : "providers go"} through this PC first` : `Goes through this PC first, then to ${places.join(", ")}`}>
        <span className="flex items-center gap-2.5">
          {app.id === "zcode" && route.on && <button type="button" className="cb-btn cb-btn-sm" onClick={() => go("providers")}>Choose</button>}
          <Switch label={`Shrink long chats in ${app.name}`} on={route.on} onChange={(next) => { if (busy) return; if (next) start(); else { setQuestion(null); void disconnect(); } }} />
        </span>
      </Row>}
      <SignInQuestion app={app} actions={actions} />
      {route?.on && route.partly && <p className="flex flex-wrap items-center justify-between gap-2 text-[13px]"><span className="cb-muted">Not all of its providers go through this PC.</span><button type="button" className="cb-btn cb-btn-sm" disabled={busy} onClick={() => void connect(false)}>Connect the rest</button></p>}
      {(route?.problem || route?.lost) && <p className="flex items-start gap-2 text-[13px]"><TriangleAlert size={15} className="mt-0.5 flex-none text-[var(--cb-warn)]" aria-hidden="true" />{route.problem ?? `Its address was changed outside this app, so it is direct again. Switch it on to connect it once more.`}</p>}
      {app.why && <p className="cb-muted text-[13px]">{app.why}</p>}
      {tool && <Row title="Document tool" desc={tool.added && !tool.current ? "Points to another copy of this app" : tool.problem ?? "Reads PDFs, Office files and scans on this PC and hands over the parts that matter"}>
        <span className="flex items-center gap-2.5">
          {tool.added && !tool.current && <button type="button" className="cb-btn cb-btn-ink cb-btn-sm" disabled={busy || !documents} onClick={() => void setTool(true)}>Repair</button>}
          <Switch label={`Document tool in ${app.name}`} on={tool.added} onChange={(next) => { if (!busy) void setTool(next); }} />
        </span>
      </Row>}
    </Land>
  );
}

const USUAL = [
  { id: "openrouter", label: "OpenRouter", url: "https://openrouter.ai/api/v1" }, { id: "openai", label: "OpenAI", url: "https://api.openai.com/v1" },
  { id: "anthropic", label: "Anthropic", url: "https://api.anthropic.com" }, { id: "deepseek", label: "DeepSeek", url: "https://api.deepseek.com" }, { id: "other", label: "Another address", url: "" },
];

function LinkRow({ link, reload, toast }: { link: Link; reload: () => Promise<void>; toast: Toast }) {
  const [check, setCheck] = useState<TestResult | "busy" | null>(null);
  const copy = useCopy(toast);
  const test = async () => { setCheck("busy"); try { setCheck(await api<TestResult>(`links/${link.id}/test`, "POST", {})); } catch (problem) { setCheck({ ok: false, ms: 0, message: (problem as Error).message }); } };
  const remove = async () => { try { await api(`links/${link.id}/remove`, "POST", {}); toast(`Removed. Give ${link.name} its old address back.`); } catch (problem) { toast((problem as Error).message, true); } await reload(); };
  return (
    <li className="grid gap-2 border-t border-[var(--cb-line)] pt-4 first:border-0 first:pt-0">
      <div className="flex flex-wrap items-center justify-between gap-2"><span className="min-w-0"><b className="font-semibold">{link.name}</b> <span className="cb-faint text-[12.5px]">to {host(link.baseUrl)}. <Last last={link.last} waiting="Waiting for its first message" /></span></span>
        <span className="flex gap-2"><button type="button" className="cb-btn cb-btn-sm" disabled={check === "busy"} onClick={() => void test()}>{check === "busy" ? "Testing…" : "Test"}<span className="sr-only"> {link.name}</span></button><button type="button" className="cb-btn cb-btn-ghost cb-btn-sm" aria-label={`Remove ${link.name}`} onClick={() => void remove()}><Trash2 size={14} aria-hidden="true" /></button></span></div>
      <div className="flex items-center gap-2"><code className="cb-well cb-scroll min-w-0 flex-1 overflow-x-auto whitespace-nowrap rounded-[14px] px-3.5 py-2.5 text-[12.5px]">{link.address}</code><button type="button" className="cb-btn cb-btn-sm" onClick={() => void copy(link.address, "Address")}><Copy size={14} aria-hidden="true" />Copy</button></div>
      {check && check !== "busy" && <p className="flex items-center gap-1.5 text-[12.5px]" role="status">{check.ok ? <Check size={15} className="flex-none text-[var(--cb-up)]" aria-hidden="true" /> : <CircleAlert size={15} className="flex-none text-[var(--cb-down)]" aria-hidden="true" />}{check.message || `${host(link.baseUrl)} answers`}</p>}
    </li>
  );
}

function AnyApp({ links, i, reload, toast }: { links: Link[]; i: number; reload: () => Promise<void>; toast: Toast }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: "", usual: "openrouter", baseUrl: USUAL[0].url });
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    setError(null);
    try { await api("links", "POST", { name: form.name, baseUrl: form.baseUrl }); setOpen(false); setForm({ name: "", usual: "openrouter", baseUrl: USUAL[0].url }); await reload(); } catch (problem) { setError((problem as Error).message); }
  };
  return (
    <SetCard i={i} title="Any other app" sub="For Cline, Roo Code and everything else that lets you set a base URL." action={!open && <button type="button" className="cb-btn cb-btn-sm" onClick={() => setOpen(true)}><Plus size={14} aria-hidden="true" />Add</button>}>
      {open && <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void add(); }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="App"><input autoFocus className="cb-input" placeholder="Cline" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} required maxLength={60} /></Field>
          <Field label="Sends its chats to"><select className="cb-input" value={form.usual} onChange={(event) => setForm({ ...form, usual: event.target.value, baseUrl: USUAL.find((item) => item.id === event.target.value)!.url })}>{USUAL.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></Field>
        </div>
        <Field label="Address it uses now" err={error}><input className="cb-input" value={form.baseUrl} onChange={(event) => setForm({ ...form, usual: "other", baseUrl: event.target.value })} placeholder="https://api.example.com/v1" required spellCheck={false} /></Field>
        <span className="flex justify-end gap-2"><button type="button" className="cb-btn cb-btn-sm" onClick={() => setOpen(false)}>Cancel</button><button className="cb-btn cb-btn-ink cb-btn-sm">Get address</button></span>
      </form>}
      {links.length > 0 && <>
        <p className="cb-muted text-[13px]">Paste the address into the app as its base URL. The app keeps using its own key.</p>
        <ul className="m-0 grid list-none gap-4 p-0">{links.map((link) => <LinkRow key={link.id} link={link} reload={reload} toast={toast} />)}</ul>
      </>}
    </SetCard>
  );
}

type Form = "json" | "claude" | "codex";
function ByHand({ tool, i, toast }: { tool: AppsInfo["tool"]; i: number; toast: Toast }) {
  const [form, setForm] = useState<Form>("json");
  const copy = useCopy(toast);
  const command = [tool.command, ...tool.args].map((part) => `"${part}"`).join(" ");
  const text = form === "json" ? JSON.stringify({ mcpServers: { [tool.name]: { command: tool.command, args: tool.args } } }, null, 2).replace(/\[\s+(.*)\s+\]/, "[$1]")
    : form === "claude" ? `claude mcp add --scope user ${tool.name} -- ${command}` : `codex mcp add ${tool.name} -- ${command}`;
  return (
    <SetCard i={i} title="Document tool by hand" sub="For any app that takes MCP servers.">
      <Segmented<Form> small label="Form" items={[{ id: "json", label: "JSON" }, { id: "claude", label: "Claude Code" }, { id: "codex", label: "Codex" }]} value={form} onChange={setForm} />
      <pre tabIndex={0} aria-label="Setup text" className="cb-scroll cb-well m-0 overflow-x-auto rounded-[14px] px-4 py-3 text-xs leading-relaxed">{text}</pre>
      <p className="cb-faint flex flex-wrap items-center justify-between gap-2.5 text-[12.5px]"><span className="min-w-0 flex-1 basis-[200px]">{form === "json" ? "Paste this into the app's list of MCP servers." : "Run this once in a terminal."}</span><button type="button" className="cb-btn cb-btn-sm text-[var(--cb-text)]" onClick={() => void copy(text, "Setup")}><Copy size={14} aria-hidden="true" />Copy</button></p>
    </SetCard>
  );
}

function PutBack({ i, reload, toast }: { i: number; reload: () => Promise<void>; toast: Toast }) {
  const [step, setStep] = useState<"idle" | "sure" | "busy">("idle");
  const [result, setResult] = useState<{ problems: string[]; back: string[]; links: string[] } | null>(null);
  const run = async () => {
    setStep("busy");
    try { setResult(await api("apps/restore", "POST", {})); } catch (problem) { toast((problem as Error).message, true); }
    await reload();
    setStep("idle");
  };
  return (
    <SetCard i={i} title="Put everything back" sub="Disconnects every app and takes the document tool out again. Your key, history and settings here stay."
      action={step === "idle" ? <button type="button" className="cb-btn cb-btn-sm" onClick={() => setStep("sure")}>Put everything back</button>
        : <span className="flex gap-2"><button type="button" className="cb-btn cb-btn-ink cb-btn-sm" disabled={step === "busy"} onClick={() => void run()}>{step === "busy" ? "Working…" : "Yes, disconnect all"}</button><button type="button" className="cb-btn cb-btn-sm" disabled={step === "busy"} onClick={() => setStep("idle")}>Cancel</button></span>}>
      {result && <div className="grid gap-2 text-[13px]" role="status">
        <p className="flex items-start gap-2"><Check size={15} className="mt-0.5 flex-none text-[var(--cb-up)]" aria-hidden="true" />{result.back.length ? `${result.back.join(", ")} ${result.back.length === 1 ? "has its" : "have their"} own settings back. Restart what is open.` : "Nothing was connected."}</p>
        {result.links.length > 0 && <p className="flex items-start gap-2"><TriangleAlert size={15} className="mt-0.5 flex-none text-[var(--cb-warn)]" aria-hidden="true" />You pasted an address from here into {result.links.join(", ")}. Give {result.links.length === 1 ? "it its" : "them their"} old address back by hand.</p>}
        {result.problems.map((text) => <p key={text} className="flex items-start gap-2"><CircleAlert size={15} className="mt-0.5 flex-none text-[var(--cb-down)]" aria-hidden="true" />{text}</p>)}
      </div>}
    </SetCard>
  );
}

export function AppsView({ toast, go }: { toast: Toast; go: (view: "providers") => void }) {
  const { data, error, reload } = useLive<AppsInfo>("apps", 4000);
  if (!data) return <div className="cb-pane p-10 text-center text-[13.5px]">{error ?? "Loading…"}</div>;
  const found = data.apps.filter((app) => app.found);
  const missing = data.apps.filter((app) => !app.found).map((app) => app.name);
  return (
    <div className="grid gap-4">
      <p className="cb-muted text-[13.5px]">Everything here can be switched off again, and the app then has exactly the settings it had before.</p>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{found.map((app, i) => <AppCard key={app.id} app={app} i={i} documents={data.documents} reload={reload} go={go} toast={toast} />)}</div>
      <div className="grid items-start gap-4 lg:grid-cols-2"><AnyApp links={data.links} i={found.length} reload={reload} toast={toast} /><ByHand tool={data.tool} i={found.length + 1} toast={toast} /></div>
      <PutBack i={found.length + 2} reload={reload} toast={toast} />
      {missing.length > 0 && <p className="cb-faint text-[12.5px]">Not found on this PC: {missing.join(", ")}. {missing.length === 1 ? "It appears" : "They appear"} here once installed.</p>}
    </div>
  );
}
