import { useEffect, useState } from "react";
import { Copy } from "lucide-react";
import { Logo } from "./App";
import { ago, compact, num, readChats, type ShrunkChat, type ShrunkPart } from "./api";

const plain = (parts: ShrunkPart[]) => parts.map(({ quotes, files, touched, digest }) => [
  quotes.length && `What was said, word for word:\n${quotes.join("\n")}`, files.length && `Pictures and files, as text:\n${files.join("\n")}`, touched.length && `Files it worked with:\n${touched.join("\n")}`, `What the tools did, condensed:\n${digest}`,
].filter(Boolean).join("\n\n")).join("\n\n");

function Part({ title, children }: { title: string; children: string }) {
  return <section className="border-t border-[var(--cb-line)] py-3.5 first:border-0 first:pt-0" style={{ contentVisibility: "auto", containIntrinsicSize: "auto 300px" }}><h3 className="cb-faint mb-1.5 text-xs font-semibold">{title}</h3><p className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed">{children}</p></section>;
}

/** What the model gets instead of the older part of a long chat. Only the app itself may read it. */
export function ShrunkChats({ names, toast }: { names: Record<string, string>; toast: (text: string, bad?: boolean) => void }) {
  const [chats, setChats] = useState<ShrunkChat[] | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [parts, setParts] = useState<ShrunkPart[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let here = true;
    readChats<{ chats: ShrunkChat[] }>().then((data) => { if (here) { setChats(data.chats); setChosen(data.chats[0]?.id ?? null); } }, (problem: Error) => { if (here) setError(problem.message); });
    return () => { here = false; };
  }, []);
  useEffect(() => {
    if (!chosen) return;
    let here = true;
    setParts(null);
    readChats<{ parts: ShrunkPart[] }>(`/${chosen}`).then((data) => { if (here) setParts(data.parts); }, (problem: Error) => { if (here) toast(problem.message, true); });
    return () => { here = false; };
  }, [chosen, toast]);
  if (!chats) return <p className="cb-pane cb-faint px-5 py-14 text-center text-[13.5px]">{error ?? "Loading…"}</p>;
  if (!chats.length) return <p className="cb-pane cb-faint px-5 py-14 text-center text-[13.5px]">No chat has been shrunk yet. Once one is, you can read here what the model gets instead of its older part.</p>;
  const chat = chats.find((item) => item.id === chosen);
  const copy = async () => { try { await navigator.clipboard.writeText(plain(parts!)); toast("Text copied"); } catch { toast("Windows did not allow copying. Select the text instead.", true); } };
  return (
    <div className="grid gap-4">
      <p className="cb-muted text-[13.5px]">This is what the model gets instead of the older part of each chat. Your app still has the whole chat.</p>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(260px,360px)_1fr]">
        <ul className="cb-pane cb-scroll m-0 grid max-h-[64vh] list-none gap-1 overflow-y-auto p-2" aria-label="Shrunk chats">
          {chats.map((item) => (
            <li key={item.id}><button type="button" aria-pressed={item.id === chosen} onClick={() => setChosen(item.id)} className={`grid w-full gap-1 rounded-[16px] px-3.5 py-3 text-left transition-colors ${item.id === chosen ? "bg-[var(--cb-well)]" : "hover:bg-[var(--cb-well)]"}`}>
              <span className="flex min-w-0 items-center gap-2 text-[13px]">{item.provider && <Logo id={item.provider} size={20} />}<b className="truncate font-semibold">{item.provider ? names[item.provider] ?? item.provider : "Earlier chat"}</b><span className="cb-faint ml-auto whitespace-nowrap text-xs">{item.at ? ago(item.at) : ""}</span></span>
              <span className="cb-muted line-clamp-2 break-words text-[12.5px]">{item.first}</span>
              <span className="cb-faint text-xs">About {item.was ? `${compact(item.was)} tokens became ${compact(item.now)}` : `${compact(item.now)} tokens`}</span>
            </button></li>
          ))}
        </ul>
        <section className="cb-pane grid gap-3.5 p-5" aria-label="Text of this chat">
          <header className="flex flex-wrap items-center justify-between gap-2"><p className="cb-muted text-[13px]">{chat && `${num(chat.messages)} ${chat.messages === 1 ? "message" : "messages"} kept word for word${chat.files ? `, ${num(chat.files)} ${chat.files === 1 ? "picture or file" : "pictures and files"} as text` : ""}`}</p><button type="button" className="cb-btn cb-btn-sm" disabled={!parts} onClick={() => void copy()}><Copy size={14} aria-hidden="true" />Copy text</button></header>
          <div tabIndex={0} aria-label="What the model gets" className="cb-scroll cb-well max-h-[56vh] overflow-y-auto rounded-[18px] px-5 py-4">
            {!parts ? <p className="cb-faint text-[13.5px]">Loading…</p> : parts.map((part, index) => (
              <div key={index} className="border-t border-[var(--cb-line)] pt-3.5 first:border-0 first:pt-0">
                {part.quotes.length > 0 && <Part title="What was said, word for word">{part.quotes.join("\n\n")}</Part>}
                {part.files.length > 0 && <Part title="Pictures and files, as text">{part.files.join("\n\n")}</Part>}
                {part.touched.length > 0 && <Part title="Files it worked with">{part.touched.join("\n")}</Part>}
                <Part title="What the tools did, condensed by ScaleDown">{part.digest}</Part>
              </div>
            ))}
          </div>
        </section>
      </div>
      <p className="cb-faint text-[12.5px]">Kept encrypted on this PC and deleted after 7 days unused. Only this window shows it; a browser at the same address cannot.</p>
    </div>
  );
}
