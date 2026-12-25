// Would a cheaper model have done the same? Takes steps from your saved chats, asks another model for the next one, and compares
// it with what really happened. The model that did answer is asked again too: it does not always repeat itself, and only the
// difference between the two says something about the cheaper one. GPT-6 Luna chose the very same next action as itself in only
// about 30% of cases, often because it did the same things in another order. So "soon" also counts what really happened within
// the next few steps; there Luna agreed with itself in 47 and 50% of 30 cases.
//
//   node tools/reroute.mjs --from gpt-6.2-sol --try gpt-6-luna      steps that Sol answered, tried with Luna
//   node tools/reroute.mjs --from gpt-6-luna --try mac              steps that Luna answered, tried on your own machine
//   node tools/reroute.mjs --count                                  what is there to test and what it cost, without asking anybody
//
// --steps says how many (24), and --notes how long chats are shortened first (see tools/score.mjs). The steps come in runs of
// neighbours, spread over all chats: a step by itself is read at the full price, 21 cents for Sol, and its neighbours come from
// the cache. --run is how long such a run is (6); one long run is cheapest for a model as dear as Astra. --most is the limit in
// dollars (2): from there on the first model is not asked again, and only the cheaper one goes on. It uses your key from ZCode's settings. Only chats that went to OpenAI before are sent there. Nothing is
// carried out: a model only says what it would do next. Answers are kept beside the chats, so that nothing is asked twice.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createPriceList } from '../price-list.mjs';
import { ANSWERS, readChats, RECORDINGS } from './record.mjs';
import { candidate, prepare, remembering, replay } from './score.mjs';
import { findModel } from './standin.mjs';

const parsed = text => { try { return JSON.parse(text); } catch { return {}; } };
const plainPath = path => String(path ?? '').replaceAll('\\', '/').toLowerCase();

/** What a reply does, in short: the tool and what it is used on. For a command, the program and what it is told to do. */
export function actionsOf({ tool_calls: calls = [] }) {
  if (!calls.length) return ['answer'];
  return calls.map(({ function: { name, arguments: text } }) => {
    const input = parsed(text);
    if (input.file_path) return `${name} ${plainPath(input.file_path)}`;
    if (typeof input.command === 'string') {
      // "cd somewhere && git status" is about git.
      const command = input.command.split(/&&|;|\n/).map(part => part.trim()).find(part => part && !/^(?:cd|export|set)\b/.test(part)) ?? input.command.trim();
      return `${name} ${command.split(/\s+/).slice(0, 2).join(' ')}`;
    }
    return `${name}${typeof input.name === 'string' ? ` ${input.name}` : ''}`;
  });
}

/** So many replies ahead, what was done still counts as soon. */
const SOON = 6;

/**
 * 'same' when the first thing really done is among what the other would do, 'soon' when something it would do was really done
 * in one of the next replies, and 'other' when not. An answer to you only counts as the same at that very step.
 */
export function compare(real, other, later = []) {
  const [[first], all] = [actionsOf(real), actionsOf(other)];
  if (all.includes(first)) return 'same';
  const soon = new Set([real, ...later].flatMap(actionsOf).filter(action => action !== 'answer'));
  return all.some(action => soon.has(action)) ? 'soon' : 'other';
}

/** The share of what the other would do that was really done in this step or soon after. */
export function overlap(real, other, later = []) {
  const all = new Set(actionsOf(other));
  const soon = new Set([...actionsOf(real), ...later.flatMap(actionsOf).filter(action => action !== 'answer')]);
  return [...all].filter(action => soon.has(action)).length / all.size;
}

/** What came right before a step. */
export function situationOf(messages, reply) {
  const before = messages[reply - 1];
  if (before?.role !== 'tool') return 'after you wrote';
  const calls = messages.slice(0, reply).findLast(message => message.tool_calls)?.tool_calls ?? [];
  const name = (calls.find(call => call.id === before.tool_call_id) ?? calls.at(-1))?.function.name ?? 'a tool';
  return `after ${name}`;
}

/** So many of the steps, as runs of up to `most` neighbours of one chat, evenly spread, so that no part of a chat decides alone. */
export function spread(steps, count, most = 6) {
  const runs = [];
  for (const step of steps) {
    const last = runs.at(-1);
    if (last && last.length < most && last[0].chat === step.chat) last.push(step); else runs.push([step]);
  }
  const wanted = Math.ceil(count / most);
  if (runs.length <= wanted) return runs;
  return Array.from({ length: wanted }, (_, at) => runs[Math.floor((at + 0.5) * runs.length / wanted)]);
}

/** Messages as OpenAI's Responses API takes them. */
export const toResponses = messages => messages.flatMap(({ role, content, tool_calls: calls = [], tool_call_id: id }) => {
  if (role === 'tool') return [{ type: 'function_call_output', call_id: id, output: content || '(nothing)' }];
  if (role !== 'assistant') return [{ role: role === 'system' ? 'developer' : 'user', content: [{ type: 'input_text', text: content }] }];
  return [...(content ? [{ role, content: [{ type: 'output_text', text: content }] }] : []), ...calls.map(call => ({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments }))];
});

/** The tools of a saved chat in the form of the chat completions API; every provider has its own. */
const toChatTool = tool => (tool.function ? tool : { type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters ?? tool.input_schema } });
const toResponsesTool = tool => { const { function: made } = toChatTool(tool); return { type: 'function', ...made }; };

/** Asks a model for the next step: { reply, usage }. */
export async function nextStep(model, { messages, tools, effort }, fetchImpl = globalThis.fetch) {
  const post = async (url, headers, body) => {
    const response = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(model.key ? { authorization: `Bearer ${model.key}` } : {}), ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(180000) });
    const text = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status} ${String(parsed(text).error?.message ?? '').slice(0, 160)}`.trim());
    return JSON.parse(text);
  };
  if (model.own) {
    const data = await post(`${model.baseUrl.replace(/\/+$/, '')}/chat/completions`, model.headers, { model: model.model, messages, tools: tools.map(toChatTool), tool_choice: 'auto', max_tokens: 4000, stream: false, ...model.more });
    return { reply: data.choices[0].message, usage: { input: data.usage?.prompt_tokens ?? 0, cached: 0, written: 0, output: data.usage?.completion_tokens ?? 0 } };
  }
  const data = await post('https://api.openai.com/v1/responses', {}, { model: model.model, store: false, input: toResponses(messages), tools: tools.map(toResponsesTool), tool_choice: 'auto', ...(effort ? { reasoning: { effort } } : {}), max_output_tokens: 16000 });
  const calls = data.output.filter(item => item.type === 'function_call').map(item => ({ id: item.call_id, function: { name: item.name, arguments: item.arguments } }));
  const { input_tokens: input = 0, input_tokens_details: read = {}, output_tokens: output = 0 } = data.usage ?? {};
  return { reply: { ...(calls.length ? { tool_calls: calls } : {}) }, usage: { input, cached: read.cached_tokens ?? 0, written: read.cache_write_tokens ?? 0, output } };
}

/** Every step of a model in the saved chats that can be tried: { chat, reply, effort, situation }. */
export const stepsOf = (chats, from) => chats.flatMap(chat => chat.steps.filter(step => step.model === from && step.provider === 'openai' && step.reply > 1).map(({ reply, effort }) => ({ chat, reply, effort, situation: situationOf(chat.messages, reply) })));

/** A chat up to a step, shortened as the gateway would have done. */
async function upTo({ chat, reply }, way) {
  const added = prepare(chat).length - chat.messages.length; // instructions, or a word about a missing start
  const items = prepare(chat).slice(0, reply + added);
  const { shrinks } = await replay(items, way, null, chat.tools);
  // Everything after the last shrink is still as it was.
  return shrinks.length ? [...shrinks.at(-1).messages, ...items.slice(shrinks.at(-1).end)] : items;
}

/**
 * Tries every step with both models: [{ situation, tried, control }], each { verdict, overlap } with 'same', 'soon' or 'other', or
 * null when it was not asked or failed.
 */
export async function run(runs, { tried, control, way, ask = nextStep, atOnce = 3, costOf = () => 0, most = Infinity, onStep = () => {} }) {
  const results = [];
  const usage = { tried: [], control: [] };
  let next = 0;
  let cost = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, runs.length) }, async () => {
    // One after the other within a run, so that each finds the one before it in the cache.
    while (next < runs.length) for (const step of runs[next++]) {
      const request = { messages: await upTo(step, way), tools: step.chat.tools, effort: step.effort };
      const [real, ...later] = step.chat.messages.slice(step.reply).filter(message => message.role === 'assistant').slice(0, SOON);
      const judge = async (name, model) => {
        try {
          const answer = await ask(model, request, name);
          usage[name].push(answer.usage);
          cost += costOf(model, answer.usage);
          return { verdict: compare(real, answer.reply, later), overlap: overlap(real, answer.reply, later) };
        } catch (error) { onStep(`${model.model}: ${error.message}`); return null; }
      };
      const [one, other] = await Promise.all([judge('tried', tried), cost < most ? judge('control', control) : null]);
      results.push({ situation: step.situation, tried: one, control: other });
    }
  }));
  return { results, usage, cost, stopped: cost >= most };
}

const percent = value => `${Math.round(value * 100)}%`;
const share = (list, name, counts = ['same', 'soon']) => {
  const asked = list.filter(result => result[name]);
  const good = asked.filter(result => counts.includes(result[name].verdict)).length;
  return asked.length ? `${percent(good / asked.length)} (${good} of ${asked.length})` : '-';
};
const average = (list, name) => {
  const asked = list.filter(result => result[name]);
  return asked.length ? percent(asked.reduce((sum, result) => sum + result[name].overlap, 0) / asked.length) : '-';
};

export function report(results, names) {
  const groups = Object.entries(Object.groupBy(results, result => result.situation)).sort((one, other) => other[1].length - one[1].length);
  const row = (label, cells) => `${label.padEnd(34)}${cells.map(cell => String(cell).padStart(22)).join('')}`;
  const both = of => ['tried', 'control'].map(of);
  return [
    row('', [names.tried, `${names.control} again`]),
    row('did something that was done soon', both(name => share(results, name))),
    ...groups.map(([situation, list]) => row(`  ${situation}`, both(name => share(list, name)))),
    row('the very same next action', both(name => share(results, name, ['same']))),
    row('of all it would do, done soon', both(name => average(results, name)))
  ].join('\n');
}

/**
 * What the saved steps of a model cost, by what for: { steps, text, again, replies }. `text` is new to it, mostly what tools
 * returned. While the big model stays in a chat it has to read that anyway, whoever chose the tool, so a cheaper one can only
 * save on `again`, what comes from the cache, and `replies`.
 */
export function spent(steps, [, read, write, reply]) {
  const sum = of => steps.reduce((total, step) => total + of(step), 0) / 1e6;
  return { steps: steps.length, text: sum(step => (step.input - step.cached) * write), again: sum(step => step.cached * read), replies: sum(step => step.output * reply) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    from: { type: 'string', default: 'gpt-6.2-sol' }, try: { type: 'string', default: 'gpt-6-luna' }, steps: { type: 'string', default: '24' }, notes: { type: 'string', default: 'none+check' },
    dir: { type: 'string', default: RECORDINGS }, count: { type: 'boolean' }, most: { type: 'string', default: '2' }, run: { type: 'string', default: '6' }
  } });
  const chats = readChats(values.dir);
  const prices = createPriceList();
  if (values.count) {
    const counts = Object.entries(Object.groupBy(chats.flatMap(chat => chat.steps), step => step.model)).map(([model, list]) => {
      const price = list[0].provider === 'openai' ? prices.find('https://api.openai.com/v1', model)?.tiers[0] : null;
      const cost = price && spent(list, price);
      return `${model}: ${list.length} steps${cost ? `, about $${(cost.text + cost.again + cost.replies).toFixed(2)}: new text $${cost.text.toFixed(2)}, read again $${cost.again.toFixed(2)}, replies $${cost.replies.toFixed(2)}` : ''}`;
    });
    console.log(counts.join('\n') || 'No steps with a known model yet.');
    process.exit();
  }
  const runs = spread(stepsOf(chats, values.from), Number(values.steps), Number(values.run));
  if (!runs.length) {
    console.log(`No steps of ${values.from} saved yet. What there is: node tools/reroute.mjs --count`);
    process.exit(1);
  }
  const [tried, control] = [await findModel(values.try), await findModel(values.from)];
  const way = await candidate(values.notes, { folder: null });
  // Your own machine takes one at a time.
  const kept = name => remembering(globalThis.fetch, { folder: join(RECORDINGS, ANSWERS), name: 'next step', run: name });
  const costOf = ({ own, model }, { input, cached, written, output }) => {
    if (own) return 0;
    const [fresh, read, write, reply] = prices.find('https://api.openai.com/v1', model)?.tiers[0] ?? [];
    if (fresh === undefined) throw new Error(`No price is known for ${model}.`);
    return ((input - cached - written) * fresh + cached * read + written * write + output * reply) / 1e6;
  };
  // Your own machine takes one at a time.
  const { results, usage, stopped } = await run(runs, { tried, control, way, ask: (model, request, name) => nextStep(model, request, kept(name)), atOnce: tried.own || Number(values.run) > 6 ? 1 : 3, costOf, most: Number(values.most), onStep: line => console.error(line) });
  console.log(`${results.length} steps of ${values.from} in ${new Set(runs.flat().map(step => step.chat.name)).size} chats${stopped ? `; ${control.model} was not asked again after $${values.most}` : ''}\n\n${report(results, { tried: tried.model, control: control.model })}\n`);
  for (const [name, model] of [['tried', tried], ['control', control]]) {
    const total = usage[name].reduce((sum, one) => sum + costOf(model, one), 0);
    console.log(`${model.model}: ${model.own ? 'your own machine, no charge' : `about $${total.toFixed(2)} for these answers`}`);
  }
}
