# Discord Bot

A Discord AI bot for a private test server. It replies in Vietnamese by default. It streams NVIDIA's reasoning into a single reply, then streams the answer into the same reply as it is generated. Long answers continue in follow-up messages after generation. Members share durable conversation history in a channel. Each thread has its own history.

## Windows setup

1. Install Node.js 24.17 or newer and run `npm ci` in this directory.
2. In the Discord Developer Portal, find your application ID and enable **Message Content Intent** under **Bot**. Install the app in your test server using the **bot** and **applications.commands** scopes. Give the bot **View Channel**, **Send Messages**, **Read Message History**, and **Send Messages in Threads** where applicable.
3. In `config.json`, set `discord.applicationId` and `discord.guildId` as strings. Optionally add channel IDs to `autoReplyChannelIds`. An empty list enables slash commands and mentions without automatic replies to ordinary messages. Add thread IDs explicitly if they should receive automatic replies.
4. Create or copy `agent.env` beside `package.json`. Git ignores `agent.env`. Add one entry for each required name.

```dotenv
NVIDIA_API_KEY='<your NVIDIA key>'
TAVILY_API_KEY='<your Tavily key>'
DISCORD_BOT_TOKEN='<your Discord bot token>'
```

For a different location, set `DISCORD_AI_SECRET_FILE` in the shell that starts the bot.

```powershell
$env:DISCORD_AI_SECRET_FILE = 'C:\path\outside\the\project\agent.env'
```

```powershell
npm start
```

Run `npm run register` when setting up the bot or updating its commands. It updates the configured server's commands and removes the retired `/ask`, `/read`, and `/search` commands.

On Wispbyte, set `JS_FILE` to `index.js`. Keep `index.js`, `package.json`, and your separately uploaded `agent.env` in `/home/container`.

The server console emits one JSON log entry per event. Filter by `requestId` to follow a Discord message or interaction through model attempts, fallback, tool calls, and reply delivery. Entries include timings, available error codes, and Discord channel IDs. Chat content, prompts, tool arguments, and credentials are excluded.

The SQLite database defaults to `data/chat.sqlite`. It stores conversation content, extracted text, sources, and the latest reasoning for each channel or thread. The latest reasoning survives bot restarts, and clearing channel history with `/reset` also clears its saved reasoning. The live reasoning preview is visible in the channel. Replies support Discord Markdown, Unicode emoji, and available custom server emoji.

## System prompts

Edit `prompts/system.txt` to change the bot's model prompts. The text before `[discord]` is the default chat prompt. Keep the section headers on their own lines and in order. The `[discord]` section receives the server's emoji list through `{{discordEmojis}}`. The bot adds `[shared]` to every chat prompt and `[image]` for requests with images. The vision model uses `[vision]` to inspect attachments.

To use a different base prompt in a channel, create another UTF-8 text file and map its channel ID to that file under `prompts.channels` in `config.json`.

```json
{
  "prompts": {
    "defaultFile": "prompts/system.txt",
    "channels": {
      "1566804908869427262": "prompts/my-channel.txt"
    }
  }
}
```

A channel-specific file replaces the default base prompt for that channel. A thread uses its own entry if set, otherwise it inherits its parent's base prompt. All other channels use the default base prompt. A different `prompts.defaultFile` also replaces the base prompt. Paths are relative to the project directory.

Prompt text and the `prompts` section of `config.json` reload on the next chat request. The bot keeps the last valid prompts if an edit is incomplete, a file is missing, or a prompt is empty. A turn already in progress keeps the prompt it started with.

Server administrators can run `/prompt view` to view the selected base prompt privately and `/prompt edit` to save a channel override in Discord. For prompts longer than the form's 4,000-character limit, use `/prompt edit file` with a UTF-8 `.txt` file up to 64 KiB. Overrides are stored in SQLite and apply to the next request. A channel's Discord override takes precedence over its configured file. Thread-specific prompts take precedence over inherited prompts. Use `/prompt reset` to remove the current channel's Discord override and return to its configured or inherited prompt.

## Commands

| Command | Action |
| --- | --- |
| `/status` | Privately view Gateway latency, connection time, chat model, active requests, saved turns, estimated context tokens, and the output token limit. |
| `/reasoning` | Privately view the reasoning for the latest answer in this channel or thread. |
| `/reset` | Clear the current channel or thread's context after private confirmation. Requires Manage Messages. |
| `/prompt` | View, edit, or reset the current channel's prompt privately. Requires Administrator. |
| `/help` | Show the available commands and supported inputs. |
| `/ping` | Show the Discord Gateway latency. |

Mention the bot or send a message in a configured AI channel. You can ask for a web search or include a public URL or same-channel Discord message link. Right-click a message and choose **Apps → Ask AI** to ask about that message. Use **Stop** to cancel your active request. Supported attachments include PNG, JPEG, TXT, Markdown, CSV, JSON, and DOCX. Send PDF pages as PNG or JPEG images.

The context estimate in `/status` uses one token per four UTF-8 bytes of the configured system prompt and saved messages in the current channel or thread. Actual model usage varies with the tokenizer, new input, and tool calls.

A request includes saved questions and answers from its channel or thread, oldest first. An image sent by itself gets a description based on the new image, without using saved chat or web sources. The description is saved so you can ask follow-up questions. If NVIDIA rejects a request because it exceeds the context window, the bot reports that error. Hosted trial requests remain subject to NVIDIA's request limits and the account's availability. Tavily handles web extraction and search under your account's credits.

NVIDIA requests use high reasoning effort for both chat and vision.
When the chat model becomes unavailable, the bot retries with `models.chatFallback` and uses it for the rest of that reply. Each new request starts with the primary chat model.

The bot can answer multiple requests in the same channel at once, up to the global `limits.concurrentTurns` setting. Each reply has its own stream and Stop button. A turn uses the channel history that was complete when the AI began processing it. Completed answers are added to the shared history in completion order.

The bot inspects up to four attached images before the chat model answers. Chat uses NVIDIA's native function calling to search the web once per turn and open up to three public URLs supplied by the user or returned by search.

## Verification

Run `npm test` for offline tests. For live verification, register the commands in the private test server, then test a mention, an ordinary message in an enabled channel, and `/status`. Check that a reasoning preview edits in place and becomes the final answer. Next try a PNG through **Ask AI**, a DOCX attachment, a question with a public link, and a request to search the web. Restart the bot to verify memory, and check `/reset` in a separate test thread.
