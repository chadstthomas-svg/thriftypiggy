import { Count, InfoDot } from "./corbel";
import { Logo } from "./App";
import { HoverCard, ProviderPreview } from "./preview";
import { compact, moneyOf, num, pct, usd, type Overview } from "./api";

/** What shrinking takes off the bill on average, and what it saved at each provider, in dollars and in tokens. */
export function SavingsCard({ data, names, period }: { data: Overview; names: Record<string, string>; period: string }) {
  const { totals: t } = data;
  const money = moneyOf(t);
  const [now, full] = money ? [money.now, money.full] : [t.after, t.before];
  const average = full ? 1 - now / full : 0;
  const ranked = Object.entries(data.providers).map(([id, v]) => ({ id, v, money: moneyOf(v) })).filter(({ v, money }) => (money && money.saved !== 0) || v.saved > 0)
    .sort((a, b) => (b.money?.saved ?? 0) - (a.money?.saved ?? 0) || b.v.saved - a.v.saved);
  const listed = ranked.some((one) => one.money?.listed);
  const early = data.since < data.recounted && data.series[0]!.at < data.recounted;
  return (
    <>
      <header className="mb-3 flex min-h-8 items-center"><h2 className="flex items-center gap-1.5 text-[15px] font-semibold">Savings leaderboard <InfoDot text="Compares each request with the same chat sent in full, at the providers' list prices. Large requests count for more in the average." /></h2></header>
      {ranked.length === 0 ? <p className="cb-faint py-8 text-center text-[13px]">Nothing saved in this period yet. It starts once a chat grows long.</p> : <>
        <div className="flex items-center gap-3.5 pb-3.5">
          <p className="text-[34px] font-semibold leading-none tracking-[-0.035em]" style={{ fontVariantNumeric: "proportional-nums" }}><Count value={Math.abs(average) * 100} format={(n) => `${Math.round(n)}%`} duration={0.9} /></p>
          <p className="grid text-[12.5px]"><b className="font-semibold">{average < 0 ? "more spent" : "saved"} on average</b><span className="cb-muted">{money ? `${usd(now)} instead of ${usd(full)}${money.listed ? " at list price" : ""}` : `${compact(now)} instead of ${compact(full)} input tokens`}</span>
            {t.priced > 0 && t.worthSaved > 0 && <span className="cb-muted">Plus {usd(t.worthSaved)} at list price on plans and your own hardware</span>}</p>
        </div>
        <ol className="m-0 grid list-none p-0">
          {ranked.map(({ id, v, money }, index) => {
            const share = money ? (money.full ? money.saved / money.full : 0) : v.percentSaved;
            return (
              <li key={id} className="border-t border-[var(--cb-line)]"><HoverCard side="top" content={<ProviderPreview id={id} name={names[id] ?? id} usage={v} unit={data.unit} billing={v.billing} period={period} />}><div tabIndex={0} className="cb-peek-row -mx-2 flex cursor-default items-center gap-2.5 rounded-xl px-2 py-2 text-[13px]">
                <span aria-hidden="true" className={`grid h-[22px] w-[22px] flex-none place-items-center rounded-full text-[11.5px] font-bold ${index ? "cb-muted bg-[var(--cb-well)]" : "bg-[var(--cb-pill)] text-[var(--cb-on-pill)]"}`}>{num(index + 1)}</span>
                <Logo id={id} size={24} /><span className="min-w-0 flex-1"><b className="block truncate font-semibold">{names[id] ?? id}</b><span className="cb-faint block truncate text-xs">{compact(v.saved)} tokens{!money ? ", no public price" : money.listed ? ", at list price" : ""}</span></span>
                {money && <span className="whitespace-nowrap font-semibold">{usd(money.saved)}</span>}
                <span className={`cb-delta min-w-[42px] justify-center ${share < 0 ? "is-down" : ""}`} style={{ paddingLeft: 7 }}>{pct(share)}<span className="sr-only"> saved</span></span>
              </div></HoverCard></li>
            );
          })}
        </ol>
        {(listed || early) && <p className="cb-faint border-t border-[var(--cb-line)] pt-2.5 text-xs">{listed && "At list price: what those tokens cost where the same model is sold. You did not pay that. "}{early && `Savings before ${new Date(data.recounted).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} were counted too high.`}</p>}
      </>}
    </>
  );
}
