import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const isSnowflake = value => typeof value === 'string' && /^\d{17,20}$/.test(value);

export function readConfigFile() {
  try {
    const config = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('Expected a JSON object.');
    }
    return config;
  } catch {
    throw new Error('Could not read a valid config.json.');
  }
}

export function loadConfig({ register = false } = {}) {
  const config = readConfigFile();
  const { discord, models, limits, databasePath } = config;
  if (!isSnowflake(discord?.applicationId) || !isSnowflake(discord?.guildId)) {
    throw new Error('Set discord.applicationId and discord.guildId in config.json.');
  }
  if (register) return config;
  if (!Array.isArray(discord.autoReplyChannelIds) ||
      discord.autoReplyChannelIds.some(id => !isSnowflake(id))) {
    throw new Error('discord.autoReplyChannelIds must be an array of channel IDs.');
  }
  if ([models?.chat, models?.vision, databasePath].some(value => typeof value !== 'string' || !value.trim())) {
    throw new Error('Set both model IDs and databasePath in config.json.');
  }
  const { chatFallback, chatTemperature } = models;
  if (chatFallback !== undefined && (typeof chatFallback !== 'string' || !chatFallback.trim())) {
    throw new Error('models.chatFallback must be a non-empty model ID.');
  }
  if (chatTemperature !== undefined &&
      (!Number.isFinite(chatTemperature) || chatTemperature < 0 || chatTemperature > 1)) {
    throw new Error('models.chatTemperature must be a number between 0 and 1.');
  }
  const bounds = {
    completionTokens: [256, 32768],
    concurrentTurns: [1, 10], cooldownMs: [0, 60000],
    attachments: [1, 4], attachmentBytes: [1, 10485760],
    documentCharacters: [1, 100000], links: [1, 3],
  };
  for (const [name, [min, max]] of Object.entries(bounds)) {
    const value = limits?.[name];
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`limits.${name} must be an integer between ${min} and ${max}.`);
    }
  }
  return { ...config, databasePath: resolve(root, databasePath) };
}

export function loadSecrets(names, path = process.env.DISCORD_AI_SECRET_FILE || join(root, 'agent.env')) {
  let values;
  try {
    values = parseEnv(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('Could not read the secret file. Place agent.env beside package.json or set DISCORD_AI_SECRET_FILE.');
  }
  const missing = names.filter(name => !values[name]?.trim() ||
    /^(?:<|your[_ -]|replace[_ -]|change[_ -]|placeholder)/i.test(values[name].trim()));
  if (missing.length) throw new Error(`Missing configuration for ${missing.join(', ')}.`);
  return Object.fromEntries(names.map(name => [name, values[name].trim()]));
}
