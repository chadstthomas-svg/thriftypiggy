# ThriftyPiggy

https://github.com/user-attachments/assets/ac98a126-4121-4841-ac0e-99381c6a771a

**[See what you would save](https://chadstthomas-svg.github.io/thriftypiggy/#simulator)** with your provider.

Long AI chats are expensive: every new message sends the whole history again. ThriftyPiggy is a small Windows app that sits between your AI apps and their providers and makes long histories shorter, with [ScaleDown](https://scaledown.ai) doing the shrinking. It also reads PDFs, Office files, scans and pictures on your PC and gives your AI apps the parts that matter.

- **Works with** Claude Code, Codex, OpenCode, ZCode, Cline, Roo Code and anything else that lets you set a base URL. Cursor and Claude Desktop get the document tool.
- **Your providers and your keys stay as they are.** Requests go where they went before, unless you pick Auto.
- **Auto, one model for ZCode** that uses your own machines, your plans and paid models in the order you set, and goes on with the next when a plan is used up, a provider has problems or a daily limit is reached.
- A Claude, ChatGPT or GLM plan is never routed or changed.
- **Shows what it does:** tokens and money saved, cache hits, and the exact text that replaced the older part of a chat.
- **Easy to leave:** one button gives every app its own settings back.

It works without a ScaleDown key too, for costs, activity and documents. This project is not made by ScaleDown or by any of the apps above.

**Free for noncommercial use.** Using it commercially takes a [commercial licence](COMMERCIAL.md), a one-time payment.

## Install

Get the newest setup from **Releases**: `ThriftyPiggy-Setup-x64.exe` for most PCs, `ThriftyPiggy-Setup-arm64.exe` for one with a Snapdragon or another ARM chip. It needs Windows 11, or Windows 10 version 2004 or later, and nothing else. It installs for your account only, without administrator rights, in `%LOCALAPPDATA%\Programs\ThriftyPiggy`.

**Windows will warn you** that it does not know the publisher, because the file is not signed yet. Choose **More info**, then **Run anyway**. To be sure that GitHub built your file from this code, compare it with `gh attestation verify <file> --repo <this repo>`.

A guide opens. It says what goes where, lists the AI apps it found, each with a **Connect** button, and asks for a ScaleDown key last. No app's settings are touched before you press its button.

Remove it under **Installed apps** in Windows; that first gives every connected app its own settings back. Your key, settings and history stay in the folder.

### Mac and Linux

The gateway and its dashboard also run there, from this code and in your browser. There is no setup, tray icon, automatic start or update yet, documents cannot be read, and shrunk chats are only kept until the gateway stops. You need Node.js 22 or later.

```sh
npm run build:ui
npm start          # then open http://127.0.0.1:8788/app/
```

## Updates

The app looks for a new release once a day, and under **Settings** when you ask. It installs one only when you press the button, after comparing the file with GitHub's checksum. No account is needed.

Your AI apps can stay open. The old gateway hands its port to the new one and finishes the replies it is working on. If a new version does not start, setup puts the previous one back.

## The app

<img src="assets/app-overview.jpg" alt="The Overview page: tokens saved, requests, prompt cache hits, chats shrunk, and a chart of tokens saved and sent per day. The figures are made up.">

- **Tray icon:** click for the last 24 hours, recent requests and the main switch; right-click for the menu. The icon turns grey when the gateway is stopped. The app restarts a stopped or stuck gateway by itself.
- **Overview:** tokens saved, provider-reported cache hits, usage by hour or day and by provider, what you saved on average, and which providers you saved the most on, in dollars and tokens. Point at a card or a provider for a preview with its cost, a small chart and details; point at a bar to see that hour or day. Rows in Activity and names in Providers have one too, with what filled the request: system prompt, tools, shrunk history, earlier and recent messages.
- **Activity:** the last 500 events, with problems picked out. ZCode says what it needs a request for, so those for a helper agent, its memory, a web page or a chat's title are marked. Point at a request to see its cost, in green when it was cheaper than the chat in full. The first request after a shrink costs more once, because the provider reads the shrunk chat afresh: it turns green when those that follow have made up for it, and red when the chat is shrunk again before that. Red also marks a long chat that went out in full, unless it was just being shrunk. **Shrunk chats** shows the text a model gets instead of the older part of a chat.
- **Apps:** the AI apps found on this PC, each with a switch for shrinking long chats and one for the document tool. **Put everything back** disconnects all of them at once and takes the tool out again; removing the app in Windows does the same first.
- **Providers:** add, edit, test and route ZCode's providers. Providers you add in ZCode later are routed by themselves once ZCode is connected. Ones you switch off stay off. Logos are read from the ZCode on this PC and are not part of this project. **Shrink long chats** can be turned off per provider, so nothing from it goes to ScaleDown. Below it is the point where chats start to shrink. It is worked out for each model, and **Change** overrules it for the one you pick. Plans and your own machines also show which public model their tokens are valued like; **Change** picks another.
- **Auto:** puts one entry into ZCode's model list that picks a model for you, see [below](#auto). Here you set who is asked in which order, and what Auto may use in a day.
- **Documents:** drop a file to see and copy its text, and choose whether ScaleDown may shorten long documents.
- **Settings:** when and how much to shrink, ScaleDown key, theme, start with Windows, restart. **Check for problems** looks at the gateway, the key, the document reader, every connected app and its last request, and offers a fix next to each problem. Its report for a bug report has no chats, keys, addresses or names of your own, and you see all of it before you copy it.

If another program holds the gateway's port, a notice names it. Once it is closed, the gateway starts by itself.

A used-up quota or a rejected key is announced once, with the provider's own reason, and stays visible until a request works again. Short rate limits are not announced.

Closing the window leaves it in the tray. Quitting leaves the gateway running, because connected apps need it.

Tokens sent and cache hits come from the providers' own usage reports. What was left out is estimated from its size, at the rate at which the provider counted the rest of the request. Models count the same text differently, so the 100k from Settings can be 120k and more in a model's own count; a request's preview shows both. None of this is a bill.

Costs are estimates too. For requests that go straight to a model's maker, prices come once a day from [models.dev](https://models.dev), which follows the makers' own lists. For the rest they come from [OpenRouter's public list](https://openrouter.ai/api/v1/models), then from models.dev for a model it lacks or when it cannot be reached. Offline, a models.dev copy in `prices.mjs` is used (`node tools/update-prices.mjs` renews it). They can differ from what a provider bills you. "Without shrinking" is the same request with the left-out text in it. That text counts as read from the provider's cache wherever the shrunk part was, and for the first request after a shrink so does everything the request before it had. It uses the higher price some models have for very long requests. ScaleDown's own charge is not included.

Flat plans and your own machines charge nothing per token. What they save is shown in dollars as well, marked "at list price" and kept apart from money you paid: it is what the same tokens cost where the same model is sold. A model nobody sells shows tokens only, until you pick a similar one under **Providers**. MiniMax has its plan and pay by use at the same address, so there the beginning of the key decides (`sk-cp-` is the plan).

## Auto

Switch it on under **Auto** and pick **Auto** in ZCode, under ThriftyPiggy. Every request then goes to the first model that is free, in one of two lists:

- **Quick things:** questions, short chats until a file is changed, chat titles, web pages, and helpers that only read. To begin with: your own machines, your plans, the cheapest paid model.
- **Real work:** chats that change files, long ones, and helpers that write. To begin with: your plans, the cheapest paid model, your own machines, then a dearer model.

What it does by itself:

- **A plan or credit is used up:** the next model answers, without ZCode noticing. MiniMax is asked when it is back, and other providers often say it in their refusal; otherwise Auto looks again after an hour.
- **A provider is overloaded, cannot be reached or stays silent:** the same. It is tried again after a minute, and less often the longer that goes on. If it is only busy for a few seconds, Auto waits.
- **An answer breaks off:** as long as nothing of it was shown, another model takes over. After that ZCode has to ask again, and Auto picks someone else.
- **Nobody is left:** you are told who is out and until when.
- **A chat keeps its model** until your message is answered. Your next message goes back to the first model that is free. ZCode's memory asks whoever answered last, because the chat is still in that model's cache.
- **Helpers with a model of their own keep it.** Their requests do not pass through Auto, and it leaves a machine of yours alone while one of them is using it.
- **Limits for a day** are in dollars for paid models and in tokens for the rest. Everything counts, but only Auto stops: a model you pick by name always answers.

**Activity** says which model answered, and why it was not the first one. GLM, Claude plans and ChatGPT sign-ins are never part of Auto. Of the plans, only MiniMax is there to begin with, because its terms allow any tool you work with yourself; look at the terms of others before you add them.

Auto speaks OpenAI's Responses API to ZCode. For all other models `translate.mjs` turns that into chat completions and the answer back while it is being written. It asks through the gateway's own address for each provider, so shrinking, pictures and costs work as always. The entry in ZCode has a password of its own, because Auto uses your keys: no other program and no website can ask it anything.

## Documents, scans and pictures

Everything is read on this PC by `DocumentReader.exe`: PDF, Word, Excel, PowerPoint, HTML, CSV, text and pictures. A PDF's own text is used where there is some; only scanned pages and pictures go through the text recognition built into Windows. That makes mistakes, mostly in long codes and file paths, so recognised text is always labelled as such.

- **In a chat that is shrunk:** pictures and files from the older part keep what they say (2,000 characters for a picture, 8,000 for a file, 24,000 in total, newest first; short ones of up to 400 characters are kept on top of that). A model that can see a picture gets the picture itself for as long as it is in the recent part.
- **For a model that cannot see:** it gets the text instead of an error. Which models that are comes from OpenRouter's list, or from the provider's own refusal, after which the same request goes out once more with text. The same picture always gives the same text, so the provider's cache keeps working. GLM requests are not touched.
- **As a tool for any AI app:** `read_document(path, question?, pages?)`, over MCP. A short file arrives whole. Of a long one, the app gets the pages that fit its question, or the pages it asks for. This also works where requests are not routed: GLM in ZCode, plan sign-ins, Cursor and Claude Desktop. It opens documents and pictures only, never settings or key files, and nothing on other computers.

**ScaleDown sees the text of a document only after you say yes.** The first long one asks. Until then, and after a no, long documents come in parts chosen on this PC. The same goes for text read from pictures.

Links and macros in documents are never opened. Old `.doc`, `.xls` and `.ppt` files have to be saved in the newer format first. Files over 100 MB are refused.

## Other AI apps

| App | Long chats | Document tool |
| --- | --- | --- |
| ZCode | yes | yes |
| Claude Code, with an Anthropic API key | yes | yes |
| Codex, with an OpenAI API key or a provider of your own | yes | yes |
| OpenCode, for providers with an API key | yes | yes |
| Cline, Roo Code and others with a base URL | yes, with an address you paste in | by hand |
| Cursor, Claude Desktop | no: their chats go through their own servers | yes |
| Any of them with a Claude, ChatGPT or GLM plan | no | yes |

- **Connecting** changes one address in the app's own settings file and leaves comments and everything else in it alone. The file is backed up first. Switching off puts back the exact old value, or the very same file if nothing else changed. An address you changed yourself in the meantime is left as it is.
- **Plans** may only be used by their own app. Claude Code and Codex are therefore asked about once, since their sign-in files are never opened. If one of them later uses a plan anyway, that request passes unchanged and uncounted, the app is disconnected, and a notice says so.
- **OpenAI's monthly API credits:** OpenAI does not accept Codex with an API key from an organization that gets the API credits of a ChatGPT subscription. That is OpenAI's rule and the same without this gateway.
- **GLM** goes straight through. If you pay for GLM by use, with a normal key, turn it on under **Providers**. Coding plan addresses are never routed.
- **Another tool like this one,** such as DietCode, cannot handle the same app at the same time. Connecting then stops with a message.

## Where providers come from

- **ZCode:** the gateway watches ZCode's provider file. ZCode offers no agent connection (ACP) that lists providers, so the file is the source.
- **Codex:** providers in `~/.codex/config.toml` that have an address and a key in an environment variable are added to ZCode once. Codex's own models use a ChatGPT sign-in instead of a key. Like a GLM subscription, that only works in its own app, so it is left alone and the sign-in file is never opened.

## How a request flows

1. An app calls `http://127.0.0.1:<port>/r/<route>/...`. The gateway looks up the real address in `routes.json` and forwards the request with the app's own credentials. (`/v1/...` still works and goes to OpenAI.)
2. `shim.mjs` reads the three wire formats these apps use (OpenAI Responses, OpenAI Chat Completions, Anthropic Messages) through one common view, so compaction behaves the same for all of them. It also translates Responses-only fields such as `reasoning` for OpenAI's chat endpoint.
3. Under the provider's start point, the request is passed on unchanged.
4. Over it, the request is still sent straight away in full, and `compactor.mjs` prepares a checkpoint **in the background**. Later turns use the checkpoint.
5. A chat the provider could not handle anyway is the exception: it waits for its checkpoint, up to four minutes, and is then sent.
6. ZCode gives up on a request that stays silent for five minutes. After four, the gateway opens the reply of a machine of your own and sends a blank every half minute, which readers ignore, until the answer comes.
7. If ScaleDown is down, too slow or out of credit, the full history is sent. ScaleDown never makes a request fail that would have worked.

### Where shrinking starts

Each model gets its own point: the lowest of the usual one from Settings (100k), 70% of what the model takes, and, for your own machines, what they read in 150 seconds. Long waits are no fun and ZCode gives up on silent ones, so a slow machine starts sooner. Chats that start sooner also keep a smaller recent part: a quarter of the start point for slow and small models, three eighths where you moved the point yourself. Tools cannot shrink, so a chat with very many of them starts a little later instead of shrinking every few turns.

Where you pay per token, a chat past that point is only shrunk once it pays (`payback.mjs`). The first request after a shrink costs more, because the provider reads the notes and what follows them afresh, and each one after it a little less. So the gateway waits until the chat has had as many requests as it takes to earn that back, and guesses that it will go on for as long again. A chat that fills up quickly by reading many files waits longest. It never waits near the size from which a model charges more for the whole request, and not where you moved the point yourself.

`limits.mjs` learns the numbers from use and keeps them in `data/limits.json`: the limit from OpenRouter's list, from the model list of your own machine (asked once a day with the request's own sign-in), or from the provider's own refusal; the reading speed from requests that were mostly new; and how many tokens the provider counts for each one the gateway estimates.

### ZCode's memory

After a finished turn ZCode sends the chat once more to note down what is worth remembering. That request has other tools than the chat (often all of them) and no thinking, so the provider finds nothing of it in its cache and reads everything at the full price. `side-requests.mjs` sends it as the chat's last request plus what is new at its end, with the chat's tools and thinking, so nearly all of it comes from the cache. A machine of your own does not have to read the chat again either. The tools left out are ones ZCode refuses in these requests anyway.

For this the last answered request of up to three chats stays in memory for 15 minutes, never on disk. If the messages or instructions differ from the chat's, or the provider refuses the request, it goes out the way ZCode wrote it. `gateway.log` says why.

### What a checkpoint contains

- A shrunk chat stays shrunk when you change its model, also to a provider with another API: it is recognised by its tool calls, words and pictures, not by how or where they are written down. The same goes for when its app changes a few messages in it, which ZCode does when it switches its tool search off or on. Messages that are new in the shrunk part are kept, and if a tool result there is unknown the chat is sent in full.
- Kept exactly: system messages, everything up to the first reply, the most recent ~20k tokens (less where shrinking starts sooner), and tool calls together with their results.
- Quoted word for word: messages up to 2,000 characters each, 40,000 in total. What you wrote goes first, then the replies, then notices from your app; the newest first within each. Of an app's routine reminders only the newest stays.
- Condensed by ScaleDown: older tool traffic and longer messages. Output that `compress` makes less than 30% smaller, such as plain logs, is summarized. A summary that mostly repeats itself or its instruction, or that is cut off, is asked for once more, then left to `compress`.
- Every file the chat read or changed, listed once by folder (4,000 characters). The app makes this list itself.
- Kept word for word even if ScaleDown drops them: the list of all other tool calls, single lines that differ from the repetitive output around them, such as the one error in a long log, and tool results of up to 400 characters (8,000 characters in total, 4,000 of them for results).
- Tools: Codex sends its tool list inside the chat, and Claude Code loads tools when it needs them. Both stay available after a shrink.

A checkpoint is reused unchanged until the conversation outgrows the trigger again. That matters: providers discount a prompt whose beginning is identical to last time, and rewriting history every turn would lose that discount. A checkpoint that would still fill 80% of the trigger is condensed further before it is used, so a very long chat loses the cache once instead of twice.

OpenAI looks for text it knows only at certain points, and after a shrink none of the usual ones is left. So the gateway marks three more: the last message before the shrunk parts and the newest two of those. They then stay in the cache through the next shrink. A mark costs nothing. If a model refuses them, the request goes out again without, and that model gets none for a week.

Checkpoints survive restarts. They are stored encrypted in `data/chats/` (AES-256-GCM), with a key that is locked to your Windows account, and deleted after 7 days without use. Started without the app, the gateway keeps them in memory only.

## Settings

The app's Settings page covers the main ones and wins over `.env`. For the rest, edit `.env` in the installed folder and restart the gateway from the tray menu.

| Setting | Default | Why |
| --- | --- | --- |
| `SCALEDOWN_TRIGGER_TOKENS` | `100000` | In replays of recorded ZCode chats at the prices of three OpenAI models, a long one (256 requests) cost 15 to 20% less than from `150000`, and a short one (99 requests) 6 to 12% more. |
| `SCALEDOWN_PRESERVE_TOKENS` | `20000` | Recent history that is always sent verbatim. In the same replays one of 92 edits lost the text it needed; with less, more did. |
| `SCALEDOWN_WAIT_MS` | `240000` | Longest a chat that is too big for its model waits to be shrunk. |
| `SCALEDOWN_MIN_ARCHIVE_TOKENS` | `20000` | Smaller spans are not worth a cache rebuild. |
| `SCALEDOWN_COMPRESS_RATE` | `0.5` | Fraction removed. On agent transcripts `0.5` kept 24 of 24 planted facts, `0.7` kept 19, `0.8` kept 14 and `auto` kept 3. |
| `SCALEDOWN_SUMMARY_MAX_TOKENS` | `4000` | The API maximum. `summarize` is only used to merge old checkpoints, or if `compress` fails. |
| `SCALEDOWN_TIMEOUT_MS` | `120000` | `summarize` took 22-52 s in testing. |
| `GATEWAY_EXCLUDE_MODELS` | `(^|/)glm` | Models passed through untouched (regular expression). Setting it overrules the GLM switch. |
| `GATEWAY_QUIET_MS` | `240000` | When a slow machine of your own is first covered for. |
| `GATEWAY_PORT` | `8788` | A new install picks a free port and writes it here. After changing it, switch connected apps off and on again. |

## Tool calls

ScaleDown's `toolcall` model always calls a tool and cannot answer in prose, so the gateway only uses it when a request demands exactly one call (`tool_choice` is `required` or names a function, and parallel calls are not enabled). ZCode sends `tool_choice: "auto"`, so its normal turns stay with the chosen model.

## Privacy

- ScaleDown receives older tool output and long messages from conversations over the trigger, from any connected app and routed provider, **including the self-hosted ones** unless you turn that off under Providers. System prompts are not sent. Common key formats are redacted first, but that is pattern matching, not a guarantee.
- Text read from pictures and documents goes to ScaleDown only after you allow it under Documents. Shrunk chats keep a part of it in their encrypted checkpoints. What another tool, such as ZCode's own file reader, puts into a chat is treated like the rest of that chat.
- For a forced tool call, ScaleDown receives the conversation without system prompts.
- Provider keys are forwarded only to that provider. They are never logged or sent to ScaleDown. Auto reads them from ZCode's settings when it asks a model, and writes them down nowhere.
- A chat on Auto may go to every model in its lists. `.env` holds the ScaleDown key in plain text.
- `data/` holds usage counts, model names, timings, learned limits, providers' error messages, settings and logs. The only chat content in it is the encrypted checkpoints; turn off **Remember shrunk chats** to delete them. The encryption protects against other accounts and copied files, not against programs running as you. **Shrunk chats** under Activity asks the gateway for their text with a proof that only the app can make, because it alone unlocks the key; a browser or another account at the same address is refused.
- Once a day the gateway downloads the public price list from OpenRouter, and from models.dev when needed. It sends no key and nothing about your usage.
- The dashboard answers only on this PC, never returns a key, and refuses changes from other websites.
- Git ignores `.env`, `routes.json` and `data/`, and the installer is built from a fixed list of program files. `tools/check-secrets.mjs` compares everything git would upload with your real keys before each push (`git config core.hooksPath .githooks`).

[PRIVACY.md](PRIVACY.md) says the same in short.

## Build it yourself

You need Node.js 22 or later and the .NET SDK, 10 or later. `build.cmd` makes `dist-setup\ThriftyPiggy-Setup-<chip>.exe`; it downloads Node.js for the installer from nodejs.org and checks it against the checksum in `tools/build.mjs`. `update.cmd` runs every test, builds, and installs over the running copy. `release.cmd` tests, then pushes a version tag; GitHub builds both setups from it, tries them on a PC without Node.js and .NET, and leaves a draft release.

```sh
npm test                                        # gateway tests, no network
npm run build                                   # dashboard, app, document reader and installer for this PC
node tools/build.mjs x64 arm64                  # the same for both kinds of PC
npm run test:reader                             # read made-up documents of every kind
npm run test:app                                # drive the real app against made-up data
npm run test:setup                              # install, update, roll back and remove in a scratch folder
npm run build:site                              # the web page with the savings simulator, in ui/site-dist
node tools/media/make.mjs                       # its picture and film, and the picture of the app above
node --env-file=.env verify-journey.mjs         # live session: provider cache across two shrinks and a restart, and ZCode's memory
node verify-auto.mjs                            # live: a small chat with tools through every model of Auto, and a handover
node verify-cache.mjs                           # what the providers' caches do when a chat's end or thinking level changes
node configure-zcode.mjs --dry-run              # show which providers would be routed
node configure-zcode.mjs                        # route them (backup in ~/.zcode/backup)
node configure-zcode.mjs --restore              # put the original addresses back
node --env-file=.env verify-scaledown.mjs       # three small ScaleDown calls
node --env-file=.env verify-luna.mjs basic      # live GPT-6 Luna checks
node --env-file=.env verify-luna.mjs compact    # live compaction, recall and cache check
node --env-file=.env verify-documents.mjs       # live: a picture across a shrink, and a question about a long PDF
node --env-file=.env verify-apps.mjs            # live: the real Codex, Claude Code and OpenCode, see the top of the file
```

## Code

| Where | What |
| --- | --- |
| `server.mjs`, `shim.mjs`, `compactor.mjs`, `recognise.mjs`, `chat-store.mjs`, `scaledown.mjs`, `routing.mjs` | The gateway |
| `provider-sync.mjs`, `logos.mjs`, `alerts.mjs` | New providers, their logos, and notices |
| `limits.mjs`, `payback.mjs` | What each model takes, how fast your machines read, where shrinking starts and when it pays |
| `auto.mjs`, `auto-models.mjs`, `auto-route.mjs`, `translate.mjs` | Auto: who answers, the models in ZCode, asking them, and the two APIs |
| `connections/`, `port.mjs` | Finding, connecting and disconnecting AI apps, and editing their settings files safely |
| `attachments.mjs`, `documents.mjs`, `mcp.mjs` | Pictures and files in chats, the Documents page and the document tool |
| `reader.mjs`, `reader/` | Turns files into text (.NET, PdfPig, Windows' own text recognition) |
| `price-list.mjs`, `pricing.mjs`, `prices.mjs` | Model prices and cost estimates |
| `metrics.mjs`, `settings.mjs`, `app-api.mjs`, `provider-config.mjs` | Usage history, settings and the dashboard's local API |
| `checkup.mjs` | Check for problems, and the report without names or addresses |
| `ui/` | Dashboard and tray panel (React, Tailwind) |
| `ui/site/` | The [web page](https://chadstthomas-svg.github.io/thriftypiggy/) with the savings simulator; a test compares its sums with the gateway's |
| `app/` | Windows tray app (.NET, WebView2) |
| `setup/` | Installer (.NET Framework, which is part of Windows) |
| `tools/` | Build, release, licence and key-check scripts, and the maker of the picture and film |
| `assets/` | Icon artwork; `npm run icons` in `ui/` renders it |

## Licence

[PolyForm Noncommercial 1.0.0](LICENSE): the code is open to read, change and share, and free for any noncommercial use. Commercial use takes a [commercial licence](COMMERCIAL.md).

The dashboard's design and building blocks are adapted from [Corbel](https://21st.dev/@codeandchill/components/corbel-sales-dashboard) by Code and Chill, with parts from [Hover Card](https://21st.dev/@kuratlielia/components/hover-card) by kuratlielia, [Prestige UI](https://github.com/vora-aryan/Prestige-UI) and [Kokonut UI](https://21st.dev/@kokonutd/components/kokonut-ai-context-meter), all under the MIT licence. PDFs are read with [PdfPig](https://github.com/UglyToad/PdfPig) (Apache 2.0). Everything else that comes with the installer is listed with its licence in `THIRD-PARTY.txt` in the install folder.

ScaleDown, ZCode, Claude, Codex and the other names belong to their owners.
