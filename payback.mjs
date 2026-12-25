// Whether it pays to shrink a chat now.
//
// The first request after a shrink costs more, once: the notes and everything behind them are new to the provider, so they are
// read at the full price. Every request from then on costs a little less, because what was left out would have come from the
// cache. Reading from the cache is 25 times cheaper than that at GPT-6.3 Astra, so it takes many requests to earn a shrink back.
// On 2026-12-25 a chat that read many files passed 100,000 tokens after 11 requests. Its first shrink cost 74 cents more and
// saved 1.5 cents a request, and five requests later the next one was due.
//
// Nobody knows how long a chat will go on. The best guess is as long again as it has been so far.

/** ScaleDown's notes are about half as long as what they replace. */
const NOTES_SHARE = 0.5;
/** So close to the size from which a model charges more for all of a request, shrinking always pays. */
const NEAR = 0.9;

/**
 * `price` has what reading from the cache and new text cost, in dollars per million tokens, and `long`, the size from which all of
 * it costs more, or null where nothing is paid per token: then shorter is always better. `asked` is the number of requests so
 * far, `known` the tokens in front that stay as they are, `gone` what would be replaced and `tail` what comes after it.
 */
export function paysOff({ price, asked, known, gone, tail }) {
  if (!price || known + gone + tail >= (price.long ?? Infinity) * NEAR) return true;
  const notes = gone * NOTES_SHARE;
  const once = (notes + tail) * Math.max(0, price.write - price.read);
  const each = (gone - notes) * price.read;
  return asked * each >= once;
}
