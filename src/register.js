import { ApplicationCommandType, REST, Routes } from 'discord.js';
import { commands } from './commands.js';
import { loadConfig, loadSecrets } from './config.js';

function configuration() {
  try {
    const { discord } = loadConfig({ register: true });
    return { discord, secrets: loadSecrets(['DISCORD_BOT_TOKEN']) };
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return null;
  }
}

const settings = configuration();
try {
  if (settings) await register(settings);
} catch (error) {
  const status = typeof error.status === 'number' ? ` (HTTP ${error.status})` : '';
  console.error(`Discord command registration failed${status}. Check network access, the application ID, server installation, and token.`);
  process.exitCode = 1;
}

async function register({ discord, secrets }) {
  const rest = new REST({ version: '10' }).setToken(secrets.DISCORD_BOT_TOKEN);
  const route = Routes.applicationGuildCommands(discord.applicationId, discord.guildId);
  for (const body of commands) await rest.post(route, { body });
  const retired = new Set(['ask', 'read', 'search']);
  for (const { id, name, type } of await rest.get(route)) {
    if (type === ApplicationCommandType.ChatInput && retired.has(name)) {
      await rest.delete(Routes.applicationGuildCommand(discord.applicationId, discord.guildId, id));
    }
  }
  console.log(`Registered ${commands.length} commands for the configured server.`);
}
