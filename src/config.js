import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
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
  const { chatTemperature } = models;
  if (chatTemperature !== undefined &&
      (!Number.isFinite(chatTemperature) || chatTemperature < 0 || chatTemperature > 1)) {
    throw new Error('models.chatTemperature must be a number between 0 and 1.');
  }
  const bounds = {
    contextTokens: [1024, 1000000], completionTokens: [256, 32768],
    timeoutMs: [1000, 240000], concurrentTurns: [1, 10], cooldownMs: [0, 60000],
    attachments: [1, 4], attachmentBytes: [1, 10485760], pdfPages: [1, 50],
    documentCharacters: [1, 100000], links: [1, 3],
  };
  for (const [name, [min, max]] of Object.entries(bounds)) {
    const value = limits?.[name];
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`limits.${name} must be an integer between ${min} and ${max}.`);
    }
  }
  if (limits.contextTokens < limits.completionTokens + 512) {
    throw new Error('Leave at least 512 context tokens beyond the completion budget.');
  }
  return { ...config, databasePath: resolve(root, databasePath) };
}

export function loadSecrets(names, path = process.env.DISCORD_AI_SECRET_FILE ||
  join(homedir(), '.config', 'nvidia', 'agent.env')) {
  let values;
  try {
    values = parseEnv(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('Could not read the external secret file. See README.md.');
  }
  const missing = names.filter(name => !values[name]?.trim() ||
    /^(?:<|your[_ -]|replace[_ -]|change[_ -]|placeholder)/i.test(values[name].trim()));
  if (missing.length) throw new Error(`Missing configuration for ${missing.join(', ')}.`);
  return Object.fromEntries(names.map(name => [name, values[name].trim()]));
}
