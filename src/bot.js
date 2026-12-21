import { Client, Events, GatewayIntentBits } from 'discord.js';
import { createAssistant } from './assistant.js';
import { loadConfig, loadSecrets, readConfigFile } from './config.js';
import { attachBot } from './discord-bot.js';
import { openHistory } from './history.js';
import { errorDetails, writeLog } from './logging.js';
import { createProviders } from './providers.js';
import { reloadPrompts } from './prompts.js';

async function start() {
  let config;
  let secrets;
  let getFilePrompt;
  try {
    config = loadConfig();
    getFilePrompt = reloadPrompts(() => readConfigFile().prompts, {
      onError: error => writeLog('prompt.reload_failed', { detail: error.message }, 'warn'),
    });
    secrets = loadSecrets(['DISCORD_BOT_TOKEN', 'NVIDIA_API_KEY', 'TAVILY_API_KEY']);
  } catch (error) {
    writeLog('bot.configuration_failed', { detail: error.message }, 'error');
    process.exitCode = 1;
    return;
  }
  writeLog('bot.starting', { guildId: config.discord.guildId, chatModel: config.models.chat,
    fallbackModel: config.models.chatFallback, visionModel: config.models.vision,
    concurrentTurns: config.limits.concurrentTurns });
  const history = await openHistory(config.databasePath);
  const { guildId } = config.discord;
  const getSavedPrompt = channelId => channelId && history.getPromptOverride(`${guildId}:${channelId}`);
  const getPrompt = (id, parentId, getOverride = getSavedPrompt, context) =>
    getFilePrompt(id, parentId, getOverride, context);
  const providers = createProviders(secrets);
  const intents = [
    GatewayIntentBits.Guilds, GatewayIntentBits.GuildExpressions,
    GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent,
  ];
  const client = new Client({ intents });
  client.on(Events.Error, error => writeLog('discord.gateway_failed', errorDetails(error), 'error'));
  client.on(Events.ShardDisconnect, (event, shard) => writeLog('discord.disconnected', { shard, code: event.code }, 'warn'));
  client.on(Events.ShardResume, (shard, replayedEvents) => writeLog('discord.resumed', { shard, replayedEvents }));
  client.once(Events.ClientReady, () => writeLog('bot.ready', { guildId }));
  attachBot({ client, config, history, getPrompt,
    answerTurn: createAssistant({ config, providers, history, getPrompt }) });
  try {
    await client.login(secrets.DISCORD_BOT_TOKEN);
  } catch (error) {
    writeLog('discord.login_failed', errorDetails(error), 'error');
    await client.destroy();
    history.close();
    process.exitCode = 1;
    return;
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      writeLog('bot.stopping', { signal });
      await client.destroy();
      process.exit(0);
    });
  }
}

start().catch(error => {
  writeLog('bot.startup_failed', errorDetails(error), 'error');
  process.exitCode = 1;
});
