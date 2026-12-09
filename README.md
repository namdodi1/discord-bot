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

Run `npm run register` before starting if you need to register the commands for a new Discord application or server.

On Wispbyte, set `JS_FILE` to `index.js`. Keep `index.js`, `package.json`, and your separately uploaded `agent.env` in `/home/container`.

Startup downloads the pinned public NVIDIA tokenizer files from Hugging Face. The SQLite database defaults to `data/chat.sqlite`. It stores conversation content, extracted text, sources, and the latest reasoning for each channel or thread. The latest reasoning survives bot restarts, and clearing channel history with `/reset` also clears its saved reasoning. The live reasoning preview is visible in the channel. Replies support Discord Markdown, Unicode emoji, and available custom server emoji.

## System prompts

Edit `prompts/system.txt` to change the default chat prompt. To use a different prompt in a channel, create another UTF-8 text file and map its channel ID to the file under `prompts.channels` in `config.json`.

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

A channel-specific file replaces the default prompt for that channel. A thread uses its own entry if set, otherwise it inherits its parent channel's prompt. All other channels use the default file. Paths are relative to the project directory.

Prompt text and the `prompts` section of `config.json` reload on the next chat request. The bot keeps the last valid prompts if an edit is incomplete, a file is missing, or a prompt is empty. A turn already in progress keeps the prompt it started with.

Server administrators can run `/prompt view` to view the effective prompt privately and `/prompt edit` to save a channel override in Discord. For prompts longer than the form's 4,000-character limit, use `/prompt edit file` with a UTF-8 `.txt` file up to 64 KiB. Overrides are stored in SQLite and apply to the next request. A channel's Discord override takes precedence over its configured file. Thread-specific prompts take precedence over inherited prompts. Use `/prompt reset` to remove the current channel's Discord override and return to its configured or inherited prompt.

## Commands

| Command | Action |
| --- | --- |
| `/ask` | Ask a question with an optional image or document. |
| `/read` | Read a public URL or same-channel Discord message link. Add a question or get a summary. |
| `/search` | Search the web and get an answer with sources. |
| `/reasoning` | Privately view the reasoning for the latest answer in this channel or thread. |
| `/reset` | Clear the current channel or thread's context after private confirmation. Requires Manage Messages. |
| `/prompt` | View, edit, or reset the current channel's prompt privately. Requires Administrator. |
| `/help` | Show the available commands and supported inputs. |
| `/ping` | Show the Discord Gateway latency. |

Right-click a message and choose **Apps → Ask AI** to ask about that message. Use **Stop** to cancel your active request. The **Sources** menu is available for 15 minutes after a sourced reply. Supported attachments include PNG, JPEG, TXT, Markdown, CSV, JSON, DOCX, and PDFs with selectable text. Send pages from scanned PDFs as images.

NVIDIA publishes a model window of up to 1M tokens for the text model and a separate 262K hosted window for the vision model. The text budget includes history, source material, and room for output. Hosted trial requests remain subject to NVIDIA's request limits and the account's availability. Tavily handles web extraction and search under your account's credits.

NVIDIA requests use high reasoning effort for both chat and vision.

The bot can answer multiple requests in the same channel at once, up to the global `limits.concurrentTurns` setting. Each reply has its own stream and Stop button. A turn uses the channel history that was complete when the AI began processing it. Completed answers are added to the shared history in completion order.

Chat uses NVIDIA's native function calling to choose web search, link reading, or image inspection as needed. The bot runs the selected tool and feeds its result back to NVIDIA while keeping the same Discord reply. A turn can perform one search, open up to three public URLs supplied by the user or returned by search, and inspect up to four attached images. The explicit `/search` and `/read` commands run the requested action directly.

## Verification

Run `npm test` for offline tests. For live verification, register the commands in the private test server, then test a mention, an ordinary message in an enabled channel, and `/ask`. Check that a reasoning preview edits in place and becomes the final answer. Next try a PNG through **Ask AI**, a text PDF or DOCX, `/read` followed by a question about the source, and `/search`. Restart the bot to verify memory, and check `/reset` in a separate test thread.
