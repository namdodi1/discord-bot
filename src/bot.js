import { Client, Events, GatewayIntentBits } from 'discord.js';
import { createAssistant } from './assistant.js';
import { loadConfig, loadSecrets, readConfigFile } from './config.js';
import { attachBot } from './discord-bot.js';
import { loadTokenizer, openHistory } from './history.js';
import { createProviders } from './providers.js';
import { reloadPrompts } from './prompts.js';

async function start() {
  let config;
  let secrets;
  let getFilePrompt;
  try {
    config = loadConfig();
    getFilePrompt = reloadPrompts(() => readConfigFile().prompts, {
      onError: error => console.warn(`Using the last valid prompts. ${error.message}`),
    });
    secrets = loadSecrets(['DISCORD_BOT_TOKEN', 'NVIDIA_API_KEY', 'TAVILY_API_KEY']);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  const count = await loadTokenizer();
  const history = await openHistory(config.databasePath);
  const { guildId } = config.discord;
  const getPrompt = (id, parentId) =>
    getFilePrompt(id, parentId, channelId => channelId && history.getPromptOverride(`${guildId}:${channelId}`));
  const providers = createProviders(secrets);
  const intents = [
    GatewayIntentBits.Guilds, GatewayIntentBits.GuildExpressions,
    GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent,
  ];
  const client = new Client({ intents });
  client.on(Events.Error, () => console.error('Discord Gateway reported an error.'));
  client.once(Events.ClientReady, () => console.log('Discord AI bot is online.'));
  attachBot({ client, config, history, getPrompt,
    answerTurn: createAssistant({ config, providers, history, count, getPrompt }) });
  try {
    await client.login(secrets.DISCORD_BOT_TOKEN);
  } catch {
    await client.destroy();
    history.close();
    throw new Error('Discord login failed.');
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      await client.destroy();
      process.exit(0);
    });
  }
}

start().catch(() => {
  console.error('Could not start the bot. Check Discord credentials and intents, SQLite access, and network access to Hugging Face.');
  process.exitCode = 1;
});
