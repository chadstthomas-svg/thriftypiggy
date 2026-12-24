import { useState } from "react";
import { ArrowRight, Check, CircleAlert, FileText, KeyRound, Scissors, type LucideIcon } from "lucide-react";
import { Logo } from "./App";
import { SignInQuestion, useAppActions } from "./apps";
import { Field, RiseTitle, SetCard } from "./corbel";
import { api, seconds, useLive, type AppsInfo, type ConnectedApp, type TestResult } from "./api";

type Toast = (text: string, bad?: boolean) => void;
const Fact = ({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children: string }) => (
  <li className="flex gap-3"><Icon size={18} className="mt-0.5 flex-none" aria-hidden="true" /><span className="grid gap-0.5"><b className="font-semibold">{title}</b><span className="cb-muted text-[13px]">{children}</span></span></li>
);

function AppRow({ app, reload, toast }: { app: ConnectedApp; reload: () => Promise<void>; toast: Toast }) {
  const actions = useAppActions(app, reload, toast);
  const { route, tool } = app;
  const connected = Boolean(route?.on);
  const nothing = route && !connected && route.problem;
  const done = connected ? "Connected" : tool?.added ? "Has the document tool" : null;
  return (
    <li className="grid gap-3 border-t border-[var(--cb-line)] pt-4 first:border-0 first:pt-0">
      <div className="flex flex-wrap items-center gap-3">
        <Logo id={app.id} name={app.name} logo={app.logo} size={32} />
        <span className="grid min-w-0 flex-1 basis-[200px]"><b className="font-semibold">{app.name}</b><span className="cb-faint text-[12.5px]">{connected && app.id === "zcode" ? "If ZCode does not follow, restart it once." : done ? app.again : nothing ? route.problem : route ? "Shrinks long chats and shows what they cost" : "Can read documents on this PC through one extra tool"}</span></span>
        {done ? <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold" role="status"><Check size={16} className="text-[var(--cb-up)]" aria-hidden="true" />{done}</span>
          : route && !nothing ? <button type="button" className="cb-btn cb-btn-ink cb-btn-sm" aria-label={`Connect ${app.name}`} disabled={actions.busy} onClick={() => actions.start()}>Connect</button>
            : tool && <button type="button" className="cb-btn cb-btn-sm" aria-label={`Add document tool to ${app.name}`} disabled={actions.busy} onClick={() => void actions.setTool(true)}>Add document tool</button>}
      </div>
      {!done && <SignInQuestion app={app} actions={actions} offerTool />}
    </li>
  );
}

function KeyForm({ saved, toast }: { saved: boolean; toast: Toast }) {
  const [key, setKey] = useState("");
  const [check, setCheck] = useState<TestResult | "busy" | null>(null);
  const save = async () => {
    setCheck("busy");
    try { await api("key", "PUT", { key }); setKey(""); setCheck(await api<TestResult>("scaledown/test", "POST", {})); } catch (problem) { setCheck(null); toast((problem as Error).message, true); }
  };
  return (
    <SetCard i={2} title="ScaleDown key" sub="Optional. Shrinking long chats needs one; costs, activity and documents work without it.">
      {check && check !== "busy" && <p className="flex items-center gap-1.5 text-[13px]" role="status">{check.ok ? <Check size={15} className="text-[var(--cb-up)]" aria-hidden="true" /> : <CircleAlert size={15} className="text-[var(--cb-down)]" aria-hidden="true" />}{check.ok ? `The key works. ScaleDown replied in ${seconds(check.ms)}.` : check.message}</p>}
      {!check && saved && <p className="flex items-center gap-1.5 text-[13px]"><Check size={15} className="text-[var(--cb-up)]" aria-hidden="true" />A key is saved already.</p>}
      <form className="flex items-end gap-2" onSubmit={(event) => { event.preventDefault(); void save(); }}><div className="flex-1"><Field label={saved ? "Replace key" : "Key from scaledown.ai"}><input className="cb-input" type="password" autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)} /></Field></div><button className="cb-btn" disabled={!key.trim() || check === "busy"}>{check === "busy" ? "Checking…" : "Save key"}</button></form>
      <p className="cb-faint text-[12.5px]">It stays in a file on this PC. You can also add it later under Settings.</p>
    </SetCard>
  );
}

/** Shown once, on a new install. Until something is connected here, no app's settings have been touched. */
export function Welcome({ hasKey, toast, onDone }: { hasKey: boolean; toast: Toast; onDone: () => Promise<void> }) {
  const { data, error, reload } = useLive<AppsInfo>("apps", 4000);
  const found = data?.apps.filter((app) => app.found) ?? [];
  const connected = found.some((app) => app.route?.on || app.tool?.added);
  return (
    <div className="mx-auto grid w-full max-w-[60rem] gap-5">
      <RiseTitle text="Welcome" />
      <div className="grid items-start gap-4 lg:grid-cols-[1fr_1.25fr]">
        <SetCard i={0} title="What goes where" sub={connected ? "For every app you connect." : "Nothing has been changed on this PC so far."}>
          <ul className="m-0 grid list-none gap-4 p-0">
            <Fact icon={KeyRound} title="Your chats go where they go now">They only pass through this PC on the way to your provider. Your API keys stay in your apps.</Fact>
            <Fact icon={Scissors} title="Long chats get shorter">The older part of a very long chat goes to ScaleDown, which sends back a shorter version. Without a ScaleDown key this never happens.</Fact>
            <Fact icon={FileText} title="Documents are read here">PDFs, Office files, scans and pictures become text on this PC. You are asked before the text of a long one goes to ScaleDown.</Fact>
          </ul>
        </SetCard>
        <SetCard i={1} title="Your AI apps" sub="Connect the ones you want. Each gets its old settings back when you switch it off.">
          {!data ? <p className="cb-faint text-[13.5px]">{error ?? "Looking for apps…"}</p>
            : found.length ? <ul className="m-0 grid list-none gap-4 p-0">{found.map((app) => <AppRow key={app.id} app={app} reload={reload} toast={toast} />)}</ul>
              : <p className="cb-muted text-[13.5px]">None of the apps this one knows is installed here. Under Apps you can get an address for any app that lets you set a base URL.</p>}
        </SetCard>
      </div>
      <KeyForm saved={hasKey} toast={toast} />
      <div className="flex justify-end"><button type="button" className="cb-btn cb-btn-ink" onClick={() => void onDone()}>{connected ? "Open the dashboard" : "Continue without connecting"}<ArrowRight size={16} aria-hidden="true" /></button></div>
    </div>
  );
}
