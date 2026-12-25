// The sums behind the savings simulator. They follow the gateway's own rules (limits.mjs, compactor.mjs, pricing.mjs);
// simulate.test.mjs compares them with the real code, so the page cannot promise what the app does not do.

const at = (tiers, input) => tiers.findLast((tier, index) => index === 0 || input > tier[4]);

const [START, KEEP] = [100000, 20000];
/** Where the app starts to shrink chats by itself, and how much of the recent part it leaves alone. */
export const planFor = (start = START) => ({ automatic: START, start, keep: start >= START ? KEEP : Math.min(KEEP, Math.round(start * 3 / 8)) });

/** The part of new messages that is conversation. The gateway quotes it word for word; the rest is tool output. */
const TALK = 0.1;
const QUOTED = 10000;
const SUMMARY = 4000;
/** ScaleDown gets a long text in pieces of this size and writes a summary of each. */
const PIECE = 20000;
const summaryOf = tokens => Math.min(tokens / 3, SUMMARY * Math.ceil(tokens / PIECE));
/** The list of actions and the single lines that are kept word for word in every shrink. */
const LISTED = 1500;
/** A shrink runs in the background, so the next few requests still go out whole. */
const LATER = 2;

/** The size of every request of one chat in tokens, with and without the app, and where each shrink took effect. */
export function chat({ requests, added, fixed, start, keep }) {
  const least = Math.min(20000, keep);
  const from = Math.max(start, fixed + keep + least * 1.5);
  const steps = [];
  let parts = []; // what replaced the older messages: [quoted, condensed] for each shrink
  let recent = 0;
  let next = null;
  let read = 0; // by ScaleDown
  const size = list => list.reduce((sum, [quoted, condensed]) => sum + quoted + condensed, 0);
  for (let i = 1; i <= requests; i += 1) {
    recent += added;
    const fresh = next && i >= next.at;
    if (fresh) { parts = next.parts; recent -= next.gone; next = null; }
    const now = fixed + size(parts) + recent;
    steps.push({ full: fixed + added * i, sent: now, shrunk: Boolean(fresh) });
    // Whole messages only, so on average half a message more than asked for stays.
    const gone = Math.floor((recent - keep) / added) * added;
    if (now <= from || next || gone < least) continue;
    const merge = size(parts) > from * 0.35;
    const quoted = Math.min(QUOTED, gone * TALK + (merge ? parts.reduce((sum, part) => sum + part[0], 0) : 0));
    let source = gone * (1 - TALK);
    read += source;
    let condensed = source * 0.5;
    if (merge) { const before = parts.reduce((sum, part) => sum + part[1], 0); condensed = summaryOf(before + source); read += before; }
    else if (fixed + keep + size(parts) + quoted + condensed > from * 0.8 && condensed > SUMMARY) { read += condensed; condensed = summaryOf(condensed); }
    next = { at: i + 1 + LATER, gone, parts: [...(merge ? [] : parts), [quoted, condensed + LISTED]] };
  }
  return { steps, read, from };
}

/** What one chat costs in dollars. `hit` is the share of repeated text the provider still has in its cache. */
export function simulate({ tiers, start, requests, added, fixed, reply, hit }) {
  const plan = planFor(start ?? undefined);
  const { steps, read, from } = chat({ requests, added, fixed, ...plan });
  const cost = (input, repeated) => {
    const rates = at(tiers, input);
    const cached = Math.min(repeated, input) * hit;
    // Some providers charge extra for text they put in the cache.
    return (cached * rates[1] + (input - cached) * Math.max(rates[0], rates[2]) + reply * rates[3]) / 1e6;
  };
  const total = { full: 0, sent: 0, paidFull: 0, paid: 0, shrinks: 0, read, start: from, automatic: plan.automatic };
  steps.forEach((step, i) => {
    const last = steps[i - 1];
    step.costFull = cost(step.full, last?.full ?? 0);
    // After a shrink only the instructions and tools at the beginning are the same as last time.
    step.cost = cost(step.sent, last ? (step.shrunk ? fixed : last.sent) : 0);
    total.full += step.full;
    total.sent += step.sent;
    total.paidFull += step.costFull;
    total.paid += step.cost;
    total.shrinks += step.shrunk ? 1 : 0;
  });
  return { ...total, steps };
}
