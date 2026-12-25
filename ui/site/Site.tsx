import { useMemo, useState, type ReactNode } from "react";
import { ChevronDown, Download, ExternalLink, Moon, RotateCcw, Sun } from "lucide-react";
import { PRICES, PRICES_FROM } from "../../prices.mjs";
import { compact, num, price, usd, useLook } from "../src/api";
import { Count, InfoDot } from "../src/corbel";
import { MODELS } from "./models.mjs";
import { simulate } from "./simulate.mjs";
import { SizeChart, type Step } from "./SizeChart";

const REPO = "https://github.com/chadstthomas-svg/thriftypiggy";
const PROVIDERS = [...new Set(MODELS.map((model) => model.provider))];
const REPLY = 500;
const WIDE = matchMedia("(min-width: 1024px)").matches;
const priceOf = (id: string) => (PRICES as Record<string, number[][]>)[id]!;
const share = (n: number) => `${Math.round(Math.abs(n) * 100)}%`;

function Slider({ label, value, show, min, max, step, onChange, note, reset }: { label: string; value: number; show: string; min: number; max: number; step: number; onChange: (value: number) => void; note?: string; reset?: ReactNode }) {
  return (
    <label className="grid gap-0.5">
      <span className="flex items-center justify-between gap-3 text-[13.5px] font-semibold"><span className="flex items-center gap-1.5">{label}{note && <InfoDot text={note} />}</span><span className="flex items-center gap-2">{reset}{show}</span></span>
      <input type="range" className="cb-range" aria-label={label} aria-valuetext={show} min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

function Simulator() {
  const [id, setId] = useState("anthropic/claude-opus-5-6");
  const [requests, setRequests] = useState(150);
  const [added, setAdded] = useState(2000);
  const [chats, setChats] = useState(20);
  const [fixed, setFixed] = useState(20000);
  const [hit, setHit] = useState(0.95);
  const [start, setStart] = useState<number | undefined>(undefined);
  const model = MODELS.find((one) => one.id === id)!;
  const tiers = priceOf(id);
  const shape = { requests, added, fixed, hit, reply: REPLY };
  const result = useMemo(() => simulate({ tiers, start, ...shape }), [id, start, requests, added, fixed, hit]);
  const all = useMemo(() => MODELS.map((one) => ({ ...one, ...simulate({ tiers: priceOf(one.id), start: undefined, ...shape }) })).sort((a, b) => a.paid / a.paidFull - b.paid / b.paidFull), [requests, added, fixed, hit]);
  const cents = (dollars: number) => Math.round(dollars * chats * 100) / 100;
  const money = cents(result.paidFull) - cents(result.paid);
  const less = 1 - result.paid / result.paidFull;
  const fewer = 1 - result.sent / result.full;
  const none = result.shrinks === 0;
  const dearer = tiers[1] ? { above: tiers.at(-1)![4]!, times: Number((tiers.at(-1)![0]! / tiers.at(-2)![0]!).toFixed(1)) } : null;
  const best = Math.max(...all.map((one) => 1 - one.paid / one.paidFull), 0.01);
  return (
    <section id="simulator" className="grid scroll-mt-6 gap-5" aria-labelledby="simulator-title">
      <div className="grid gap-1.5">
        <h2 id="simulator-title" className="text-[clamp(24px,3vw,34px)] font-semibold leading-tight tracking-[-0.025em]">What would you save?</h2>
        <p className="cb-muted max-w-[62ch] text-[15px]">Pick your provider and describe a usual chat. The page follows the app's own rules and the providers' list prices.</p>
      </div>
      <div className="grid gap-5 lg:grid-cols-[minmax(300px,380px)_minmax(0,1fr)]">
        <form className="cb-pane grid content-start gap-5 p-5" onSubmit={(e) => e.preventDefault()} aria-label="Your usual chat">
          <fieldset className="m-0 grid gap-2.5 border-0 p-0">
            <legend className="mb-2.5 p-0 text-[13.5px] font-semibold">Provider</legend>
            <div className="flex flex-wrap gap-1.5">
              {PROVIDERS.map((name) => <button key={name} type="button" aria-pressed={name === model.provider} className={`cb-btn cb-btn-sm ${name === model.provider ? "cb-btn-ink" : ""}`} onClick={() => { setId(MODELS.find((one) => one.provider === name)!.id); setStart(undefined); }}>{name}</button>)}
            </div>
            <span className="relative block">
              <select aria-label="Model" className="cb-input" value={id} onChange={(e) => { setId(e.target.value); setStart(undefined); }}>
                {MODELS.filter((one) => one.provider === model.provider).map((one) => <option key={one.id} value={one.id}>{one.name}</option>)}
              </select>
              <ChevronDown size={16} className="cb-muted pointer-events-none absolute right-3.5 top-3" aria-hidden="true" />
            </span>
            <p className="cb-faint text-xs">{price(tiers[0]![0]!)} per million new tokens, {price(tiers[0]![1]!)} for repeated ones, {price(tiers[0]![3]!)} for replies</p>
          </fieldset>
          <Slider label="Requests in a chat" value={requests} show={num(requests)} min={10} max={300} step={10} onChange={setRequests} note="Every message you send is a request, and so is every tool call an AI app makes on its own." />
          <Slider label="New tokens per request" value={added} show={num(added)} min={500} max={5000} step={250} onChange={setAdded} note="Your message, the reply, and what tools returned, such as a file or test output." />
          <Slider label="Such chats a month" value={chats} show={num(chats)} min={1} max={200} step={1} onChange={setChats} />
          <details open={WIDE}>
            <summary className="cb-muted cursor-pointer text-[13.5px] font-semibold">Fine-tune</summary>
            <div className="mt-4 grid gap-5">
              <Slider label="Repeated text found in the cache" value={hit * 100} show={`${Math.round(hit * 100)}%`} min={0} max={100} step={5} onChange={(value) => setHit(value / 100)} note="Providers charge much less for text they have just seen. After a long pause they forget it." />
              <Slider label="Instructions and tools" value={fixed} show={`${compact(fixed)} tokens`} min={0} max={60000} step={5000} onChange={setFixed} note="Sent with every request. This part cannot be shrunk." />
              <Slider label="Start to shrink at" value={start ?? result.automatic} show={`${compact(start ?? result.automatic)} tokens`} min={40000} max={300000} step={10000} onChange={setStart} note="The app picks this for each model. You can change it there too."
                reset={start !== undefined && <button type="button" className="cb-btn cb-btn-sm" style={{ height: 26, padding: "0 10px" }} onClick={() => setStart(undefined)}><RotateCcw size={12} aria-hidden="true" />Automatic</button>} />
            </div>
          </details>
        </form>
        <div className="grid min-w-0 content-start gap-5">
          <p className="sr-only" role="status">{none ? "This chat is too short to shrink." : `${model.name}: ${usd(Math.abs(money))} ${money < 0 ? "extra" : "saved"} a month, ${share(fewer)} fewer tokens.`}</p>
          <div className="grid gap-5 sm:grid-cols-3">
            <div className="cb-tile cb-ocean grid content-between gap-3 p-5 sm:col-span-1">
              <p className="cb-muted text-[13px] font-semibold">{money < -0.005 ? "Extra cost a month" : "Saved a month"}</p>
              <p className="text-[34px] font-semibold leading-none tracking-[-0.03em]"><Count value={Math.abs(money)} format={usd} duration={0.5} /></p>
              <p className="cb-muted text-[13px]">{none ? "This chat is too short to shrink" : `${usd(result.paid * chats)} instead of ${usd(result.paidFull * chats)}`}</p>
            </div>
            <div className="cb-tile cb-mint grid content-between gap-3 p-5">
              <p className="cb-muted text-[13px] font-semibold">Cost</p>
              <p className="text-[34px] font-semibold leading-none tracking-[-0.03em]">{none ? "Same" : `${share(less)} ${less >= 0 ? "less" : "more"}`}</p>
              <p className="cb-muted text-[13px]">{none ? `Shrinking starts at ${compact(result.start)} tokens` : less < 0 ? "Each shrink empties the cache once, and this chat ends before that pays off" : less < fewer ? "Repeated tokens are cheap, so cost falls less than tokens do" : "Most requests stay below the size that costs more"}</p>
            </div>
            <div className="cb-tile cb-lemon grid content-between gap-3 p-5">
              <p className="cb-muted text-[13px] font-semibold">Tokens sent</p>
              <p className="text-[34px] font-semibold leading-none tracking-[-0.03em]">{none ? "Same" : `${share(fewer)} fewer`}</p>
              <p className="cb-muted text-[13px]">{none ? "Short chats go out as they are" : `Each chat is shrunk ${result.shrinks === 1 ? "once" : `${result.shrinks} times`}`}</p>
            </div>
          </div>
          <SizeChart steps={result.steps as Step[]} dearer={dearer} />
        </div>
      </div>
      <section className="cb-pane p-5" aria-labelledby="compare-title">
        <header className="mb-3 grid gap-1"><h3 id="compare-title" className="text-[15px] font-semibold">The same {chats === 1 ? "chat" : `${num(chats)} chats`} with every model</h3><p className="cb-muted text-[13px]">A month, with the start point the app picks by itself. Press a row to see it above.</p></header>
        <table className="text-left text-[13.5px]">
          <thead className="cb-faint text-xs"><tr><th className="py-2 pl-2 font-semibold">Model</th><th className="hidden text-right font-semibold sm:table-cell">Without</th><th className="text-right font-semibold">With</th><th className="pl-6 font-semibold">Saved</th></tr></thead>
          <tbody>
            {all.map((one) => {
              const saved = 1 - one.paid / one.paidFull;
              return (
                <tr key={one.id} className="site-row border-t border-[var(--cb-line)]" aria-selected={one.id === id} onClick={() => { setId(one.id); setStart(undefined); document.getElementById("simulator")?.scrollIntoView(); }}>
                  <td className="py-2 pl-2"><button type="button" className="text-left font-semibold">{one.name}</button> <span className="cb-faint text-xs max-sm:block">{one.provider}</span></td>
                  <td className="hidden text-right sm:table-cell">{usd(one.paidFull * chats)}</td>
                  <td className="text-right">{usd(one.paid * chats)}</td>
                  <td className="w-[42%] pl-6 pr-2"><span className="flex items-center gap-2.5"><i className="h-2.5 min-w-0 rounded-r-[4px] bg-[var(--sd-saved)]" style={{ width: `${(Math.max(0, saved) / best) * 70}%` }} aria-hidden="true" /><span className="whitespace-nowrap font-semibold">{Math.abs(saved) < 0.005 ? "Same" : saved < 0 ? `${share(saved)} more` : share(saved)}</span></span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
      <div className="cb-muted grid gap-2 text-[13.5px] sm:grid-cols-2 sm:gap-x-8">
        <p><b className="font-semibold text-[var(--cb-text)]">An estimate, not a bill.</b> List prices from <a className="underline underline-offset-2" href="https://models.dev">models.dev</a>, {new Date(PRICES_FROM).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" })}, with {REPLY} tokens per reply. The app shows what you really use.</p>
        <p><b className="font-semibold text-[var(--cb-text)]">ScaleDown's own charge is not in it.</b> It would read about {compact(result.read * chats)} tokens a month here. See <a className="underline underline-offset-2" href="https://scaledown.ai">scaledown.ai</a> for its price.</p>
        <p><b className="font-semibold text-[var(--cb-text)]">Only for paying by use.</b> Claude, ChatGPT and GLM plans have no price per token, and the app never routes them.</p>
        <p><b className="font-semibold text-[var(--cb-text)]">Some AI apps shorten long chats themselves</b> once a model is full. With those, you save less than shown on very long chats.</p>
      </div>
    </section>
  );
}

const STEPS: [string, string][] = [
  ["Connect", "The app finds Claude Code, Codex, OpenCode and ZCode on your PC. One button connects each of them, and one puts everything back."],
  ["Work as usual", "Requests go to the same provider with the same key. Short chats are not touched."],
  ["Long chats get shorter", "ScaleDown condenses the older part in the background. Recent messages stay exactly as they are."]
];

export function Site() {
  const look = useLook();
  return (
    <div data-theme={look.dark ? "dark" : "light"} data-palette="sage" className="cb relative isolate min-h-dvh w-full">
      <div className="cb-mesh pointer-events-none fixed inset-0 -z-10 overflow-hidden" aria-hidden="true"><i /><i /><i /></div>
      <div className="mx-auto grid w-full max-w-[76rem] gap-14 px-5 pb-12 pt-5 lg:gap-20 lg:px-8">
        <header className="flex items-center gap-3">
          <img src="./icon.svg" alt="" className="h-10 w-10" />
          <span className="grid leading-[1.2]"><b className="text-[17px] font-bold tracking-[-0.02em]">ThriftyPiggy</b><small className="cb-muted text-xs">Works with ScaleDown</small></span>
          <nav className="ml-auto flex items-center gap-1" aria-label="Page">
            <a className="cb-btn cb-btn-ghost max-sm:hidden" href="#simulator">Simulator</a>
            <a className="cb-btn cb-btn-ghost" href={REPO}>GitHub</a>
            <button type="button" className="cb-btn cb-btn-ghost" style={{ width: 40, padding: 0 }} aria-label={look.dark ? "Use light theme" : "Use dark theme"} onClick={() => look.change({ theme: look.dark ? "light" : "dark" })}>{look.dark ? <Sun size={18} /> : <Moon size={18} />}</button>
          </nav>
        </header>
        <main className="grid gap-16 lg:gap-24">
          <section className="grid items-center gap-10 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            <div className="grid gap-5">
              <h1 className="text-balance text-[clamp(36px,5vw,60px)] font-semibold leading-[1.02] tracking-[-0.035em]">Make long AI chats cheaper</h1>
              <p className="cb-muted max-w-[46ch] text-pretty text-[17px] leading-relaxed">Every new message sends the whole chat again. ThriftyPiggy shortens the older part first. Your AI apps, providers and keys stay as they are.</p>
              <div className="flex flex-wrap gap-2.5">
                <a className="cb-btn cb-btn-ink" style={{ height: 46, padding: "0 20px", fontSize: 15 }} href={`${REPO}/releases/latest/download/ThriftyPiggy-Setup-x64.exe`}><Download size={17} aria-hidden="true" />Download for Windows</a>
                <a className="cb-btn" style={{ height: 46, padding: "0 20px", fontSize: 15 }} href="#simulator">See what you'd save</a>
              </div>
              <p className="cb-faint text-[13px]">For Intel and AMD. There is also a version <a className="underline underline-offset-2" href={`${REPO}/releases/latest/download/ThriftyPiggy-Setup-arm64.exe`}>for ARM</a>, such as Snapdragon. Windows warns about it, because it is not signed yet. <a className="underline underline-offset-2" href={`${REPO}#mac-and-linux`}>Mac and Linux</a> run it from the code.</p>
            </div>
            <video id="film" className="aspect-video w-full scroll-mt-6 rounded-[22px] bg-[var(--cb-ocean)] shadow-[var(--cb-shadow-pop)]" controls muted playsInline preload="metadata" poster="./poster.jpg" src="./thriftypiggy.mp4" aria-label="A short film without sound that shows how ThriftyPiggy works. Its captions are part of the picture." />
          </section>
          <Simulator />
          <section className="grid gap-5" aria-labelledby="how-title">
            <h2 id="how-title" className="text-[clamp(24px,3vw,34px)] font-semibold leading-tight tracking-[-0.025em]">How it works</h2>
            <ol className="m-0 grid list-none gap-5 p-0 md:grid-cols-3">
              {STEPS.map(([title, text]) => <li key={title} className="cb-pane grid content-start gap-2 p-5"><h3 className="text-[17px] font-semibold">{title}</h3><p className="cb-muted text-[14.5px] leading-relaxed">{text}</p></li>)}
            </ol>
            <p className="cb-muted max-w-[72ch] text-[15px]">It also reads PDFs, Office files, scans and pictures on your PC and gives your AI apps the parts that matter. What it keeps, what it sends and to whom is in the <a className="underline underline-offset-2" href={`${REPO}/blob/main/PRIVACY.md`}>privacy page</a>.</p>
          </section>
        </main>
        <footer className="cb-muted grid gap-2 border-t border-[var(--cb-line)] pt-6 text-[13px]">
          <p>Free for noncommercial use. Commercial use takes a <a className="underline underline-offset-2" href={`${REPO}/blob/main/COMMERCIAL.md`}>commercial licence</a>, a one-time payment.</p>
          <p>Not made by ScaleDown or by any of the AI apps and providers named here. <a className="inline-flex items-center gap-1 underline underline-offset-2" href={REPO}>Code and licence on GitHub<ExternalLink size={12} aria-hidden="true" /></a></p>
        </footer>
      </div>
    </div>
  );
}
