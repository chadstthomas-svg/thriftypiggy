# Privacy

ThriftyPiggy runs on your PC. There is no account, no tracking and no crash reporting, and nothing is ever sent to the people who make it.

| What | Where it goes | When |
| --- | --- | --- |
| Your chats, with your provider key | To the provider you set in your AI app, as before | Every request of a connected app |
| Your chats on Auto, with the key ZCode has for that provider | To the models in Auto's lists, whichever answers | Only when you switched Auto on and picked it in ZCode. You choose who is in the lists |
| The question when a used-up MiniMax plan is back, with its key | To MiniMax | When Auto finds the plan used up |
| The older part of a very long chat | To ScaleDown (api.scaledown.ai), which sends back a shorter version | Only with a ScaleDown key, and only for chats past the point where shrinking starts. Can be turned off as a whole and per provider. System prompts are not sent, and common key formats are removed first, which is pattern matching and no guarantee |
| The text of a long document | To ScaleDown | Only after you said yes to that question |
| A request for the price list | To openrouter.ai, and to models.dev when needed | Once a day; it says nothing about you or your use |
| A question for the newest version | To GitHub | Once a day |

What stays on your PC, in `%LOCALAPPDATA%\Programs\ThriftyPiggy`: your ScaleDown key as plain text in `.env`, usage counts and costs, provider names and addresses, settings, logs without chat text, and shrunk chats, encrypted for your Windows account and deleted after 7 days without use. The last request of up to three chats stays in the running app's memory for 15 minutes and is never written to disk. Removing the app leaves these files; delete the folder to be rid of them.

What providers and ScaleDown do with the text they get is up to their own terms.
