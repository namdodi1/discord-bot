# Discord Bot Repository Guide

These instructions apply throughout the repository. The bot uses JavaScript ES modules, discord.js, and Node.js 24.17.0 or later. See README.md for Discord and Wispbyte setup.

## Run and test

- Run commands from the directory containing package.json. Use npm ci to install the versions in the lockfile.
- Run npm test after editing code or tests. Skip the suite for prompt-only edits. The offline tests live in test/bot.test.js. Mock external services and use in-memory SQLite for history tests. Use fixture text to test prompt loading, overrides, and reloads. Keep production prompt wording out of assertions.
- npm start launches index.js and connects to Discord. Wispbyte uses the same entry point with JS_FILE=index.js.
- npm run register updates commands on the configured Discord server. Run it during server setup or when deploying changes to command names, descriptions, or options.

## Where to make changes

- Define Discord commands in src/commands.js. Handle interactions and send replies in src/discord-bot.js. Update /help and the README command table when command usage changes.
- Define model tools and coordinate turns in src/assistant.js. Call NVIDIA and Tavily through src/providers.js. Image replies go from send_image through searchImages to a Discord image embed.
- Read incoming attachments in src/attachments.js and parse documents in src/documents.js. Split long replies in src/presentation.js.
- Edit prompts/system.txt for the default prompt. Prompt selection lives in src/prompts.js and SQLite history lives in src/history.js. Preserve the history scope of each channel and thread.

## Configuration and data

Store shared settings in config.json. The bot reads tokens and API keys from agent.env beside package.json or the path in DISCORD_AI_SECRET_FILE. Keep secret values out of source code, logs, and commits. The default data/chat.sqlite database contains live chat history and administrator prompt overrides. Use a separate database to test schema changes or /reset behavior.

## Git workflow

Always commit and push the changes for the current task to the remote branch once verification is complete. Stage only files that belong to the task, verify the push before reporting completion, and report the specific error if it fails. Follow any branch or push instructions the user gives for the task.
