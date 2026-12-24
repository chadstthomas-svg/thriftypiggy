import { useEffect, useRef, useState } from "react";
import { CircleAlert, Copy, FileText, FileUp, LoaderCircle, X } from "lucide-react";
import { Row, Segmented, SetCard, Switch } from "./corbel";
import { api, num, readDocument, useLive, type DocumentsInfo, type GatewaySettings, type ReadFile } from "./api";

const KIND: Record<string, string> = { pdf: "PDF", word: "Word", excel: "Excel", powerpoint: "PowerPoint", text: "Text", picture: "Picture" };
const TYPES = ".pdf,.docx,.docm,.xlsx,.xlsm,.pptx,.pptm,.html,.htm,.csv,.tsv,.txt,.md,.log,.png,.jpg,.jpeg,.gif,.bmp,.tif,.tiff,.webp,.heic";
const count = (n: number, unit: string) => `${num(n)} ${unit}${n === 1 ? "" : "s"}`;
const plainText = (file: ReadFile) => file.pages.map((page) => (file.total > 1 ? `--- ${file.unit} ${page.number}${page.name ? ` (${page.name})` : ""} ---\n${page.text}` : page.text)).join("\n\n");

type Toast = (text: string, bad?: boolean) => void;
const useCopy = (toast: Toast) => async (text: string, what: string) => {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { toast("Windows did not allow copying. Select the text instead.", true); }
};

function ReadCard({ available, toast }: { available: boolean; toast: Toast }) {
  const [state, setState] = useState<{ busy?: string; file?: ReadFile; error?: string }>({});
  const [over, setOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const latest = useRef(0);
  const copy = useCopy(toast);
  const open = async (file: File | undefined) => {
    if (!file) return;
    const turn = ++latest.current;
    setState({ busy: file.name });
    try {
      const read = await readDocument(file);
      if (latest.current === turn) setState({ file: read });
    } catch (problem) { if (latest.current === turn) setState({ error: (problem as Error).message }); }
  };
  // A file dropped next to the box would otherwise replace the whole page.
  useEffect(() => {
    const stop = (event: DragEvent) => event.preventDefault();
    window.addEventListener("dragover", stop);
    window.addEventListener("drop", stop);
    return () => { window.removeEventListener("dragover", stop); window.removeEventListener("drop", stop); };
  }, []);
  const { file } = state;
  const recognised = file?.pages.filter((page) => page.scanned).length ?? 0;
  return (
    <SetCard i={0} title="Read a file" sub="Turns documents, scans and pictures into text on this PC. Nothing is uploaded or kept."
      action={file && <span className="flex gap-2"><button type="button" className="cb-btn cb-btn-sm" onClick={() => void copy(plainText(file), "Text")}><Copy size={14} aria-hidden="true" />Copy text</button><button type="button" className="cb-btn cb-btn-ghost cb-btn-sm" onClick={() => setState({})}><X size={14} aria-hidden="true" />Close</button></span>}>
      <input ref={picker} type="file" accept={TYPES} className="hidden" onChange={(event) => { void open(event.target.files?.[0]); event.target.value = ""; }} />
      {!file && (
        <button type="button" disabled={!available || Boolean(state.busy)} onClick={() => picker.current?.click()}
          onDragOver={(event) => { event.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
          onDrop={(event) => { event.preventDefault(); setOver(false); void open(event.dataTransfer.files[0]); }}
          className={`grid min-h-[260px] w-full place-items-center rounded-[18px] border border-dashed px-6 py-10 text-center transition-colors ${over ? "border-[var(--cb-text)] bg-[var(--cb-well)]" : "border-[var(--cb-line-2)] hover:bg-[var(--cb-well)]"}`}>
          <span className="grid justify-items-center gap-2">
            {state.busy ? <LoaderCircle size={26} className="animate-spin" aria-hidden="true" /> : <FileUp size={26} className="cb-muted" aria-hidden="true" />}
            <b className="text-[15px] font-semibold" aria-live="polite">{state.busy ? `Reading ${state.busy}` : available ? "Drop a file here, or click to choose one" : "The document reader is missing"}</b>
            <span className="cb-faint text-[12.5px]">{available ? "PDF, Word, Excel, PowerPoint, HTML, CSV, text and pictures, up to 100 MB" : "Install the app again to get it back."}</span>
          </span>
        </button>
      )}
      {state.error && <p className="flex items-center gap-2 text-[13.5px]" role="alert"><CircleAlert size={16} className="flex-none text-[var(--cb-down)]" aria-hidden="true" />{state.error}</p>}
      {file && <>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]" role="status">
          <span className="flex min-w-0 items-center gap-2"><FileText size={16} className="flex-none" aria-hidden="true" /><b className="truncate font-semibold">{file.name}</b></span>
          <span className="cb-muted">{KIND[file.kind] ?? file.kind}{file.total > 1 && `, ${count(file.total, file.unit)}`}, about {num(file.tokens)} tokens</span>
        </div>
        {recognised > 0 && <p className="cb-muted text-[12.5px]">{recognised === file.pages.length ? "The text was" : `The text of ${count(recognised, file.unit)} was`} recognised from a picture, so check names and numbers.</p>}
        {file.pages.length < file.total && <p className="cb-muted text-[12.5px]">Only the first {count(file.pages.length, file.unit)} could be read in time.</p>}
        <div tabIndex={0} aria-label={`Text of ${file.name}`} className="cb-scroll cb-well max-h-[56vh] overflow-y-auto rounded-[18px] px-5 py-4">
          {file.pages.map((page) => (
            <section key={page.number} className="border-t border-[var(--cb-line)] py-3 first:border-0 first:pt-0" style={{ contentVisibility: "auto", containIntrinsicSize: "auto 300px" }}>
              {file.total > 1 && <h3 className="cb-faint mb-1.5 text-xs font-semibold first-letter:uppercase">{file.unit} {page.number}{page.name && `, ${page.name}`}{page.scanned && ", recognised"}</h3>}
              <p className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed" style={{ tabSize: 4 }}>{page.text || <span className="cb-faint">No readable text</span>}</p>
            </section>
          ))}
        </div>
      </>}
    </SetCard>
  );
}

export function DocumentsView({ toast, onAnswer, go }: { toast: Toast; onAnswer: () => void; go: (view: "apps") => void }) {
  const { data, error } = useLive<DocumentsInfo>("documents", 10000);
  const settings = useLive<{ settings: GatewaySettings }>("settings", 15000);
  if (!data || !settings.data) return <div className="cb-pane p-10 text-center text-[13.5px]">{error ?? settings.error ?? "Loading…"}</div>;
  const s = settings.data.settings;
  const save = async (changes: Partial<GatewaySettings>) => {
    try { await api("settings", "PUT", changes); toast("Saved"); } catch (problem) { toast((problem as Error).message, true); }
    await settings.reload();
    onAnswer();
  };
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[1.15fr_1fr]">
      <ReadCard available={data.available} toast={toast} />
      <div className="grid gap-4">
        <SetCard i={1} title="In your chats" sub="Pictures and files are read on this PC. Models that can see a picture always get the picture itself.">
          <Row title="Shorten long documents" desc={data.gateway.scaledownKeyConfigured ? "ScaleDown picks out what matters. For that, the document's text is sent to it, as your chats are" : "Works once there is a ScaleDown key. Until then, long documents come in parts"}><Segmented<GatewaySettings["shrinkDocuments"]> small label="Shorten long documents with ScaleDown" items={[{ id: "ask", label: "Ask me" }, { id: "yes", label: "Yes" }, { id: "no", label: "No" }]} value={s.shrinkDocuments} onChange={(shrinkDocuments) => void save({ shrinkDocuments })} /></Row>
          <Row title="Help models that cannot see" desc="They get the text in a picture or file instead of an error"><Switch label="Help models that cannot see" on={s.readPictures} onChange={(readPictures) => void save({ readPictures })} /></Row>
        </SetCard>
        <SetCard i={2} title="In your AI apps" sub="One extra tool, read_document. The app asks for a file and gets the parts that matter instead of all of it.">
          <Row title="Add it to an app" desc="Works with every model, also where chats are not routed, GLM for example"><button type="button" className="cb-btn cb-btn-sm" onClick={() => go("apps")}>Open Apps</button></Row>
        </SetCard>
      </div>
    </div>
  );
}
