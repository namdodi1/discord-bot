import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const systemFile = 'prompts/system.txt';

function readPrompt(file, label, root) {
  if (typeof file !== 'string' || !file.trim()) {
    throw new Error(`${label} must be a path to a UTF-8 prompt file.`);
  }
  let prompt;
  try {
    prompt = readFileSync(resolve(root, file), 'utf8').trim();
  } catch {
    throw new Error(`Could not read the prompt file configured in ${label}: ${file}`);
  }
  if (!prompt) throw new Error(`The prompt file configured in ${label} is empty: ${file}`);
  return prompt;
}

function readSystemPrompts(root = projectRoot) {
  const prompt = readPrompt(systemFile, 'the system prompt template', root);
  const [base, discordHeader, discord, sharedHeader, shared, imageHeader, image, visionHeader, vision, extra] =
    prompt.split(/^\[(discord|shared|image|vision)\]\r?$/m).map(section => section.trim());
  if (!base || discordHeader !== 'discord' || !discord?.includes('{{discordEmojis}}') ||
      sharedHeader !== 'shared' || !shared || imageHeader !== 'image' || !image ||
      visionHeader !== 'vision' || !vision || extra !== undefined) {
    throw new Error(`${systemFile} must contain default instructions and the [discord], [shared], [image], and [vision] sections in order.`);
  }
  return { base, discord, shared, image, vision };
}

export function loadVisionPrompt() {
  return readSystemPrompts().vision;
}

export function loadPrompts(settings = {}, root = projectRoot) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('prompts must be an object in config.json.');
  }
  const { defaultFile = systemFile, channels = {} } = settings;
  if (!channels || typeof channels !== 'object' || Array.isArray(channels)) {
    throw new Error('prompts.channels must map Discord channel IDs to prompt files.');
  }
  const usesSystemFile = typeof defaultFile === 'string' && resolve(root, defaultFile) === resolve(root, systemFile);
  const template = readSystemPrompts(usesSystemFile ? root : projectRoot);
  const defaultPrompt = usesSystemFile ? template.base : readPrompt(defaultFile, 'prompts.defaultFile', root);
  const overrides = new Map();
  for (const [id, file] of Object.entries(channels)) {
    if (!/^\d{17,20}$/.test(id)) throw new Error(`Invalid Discord channel ID in prompts.channels: ${id}`);
    overrides.set(id, readPrompt(file, `prompts.channels.${id}`, root));
  }
  return (channelId, parentChannelId, getOverride, context) => {
    const base = getOverride?.(channelId) ?? overrides.get(channelId) ??
      getOverride?.(parentChannelId) ?? overrides.get(parentChannelId) ?? defaultPrompt;
    if (!context) return base;
    const { discordEmojis, hasImages } = context;
    const chat = [
      base,
      discordEmojis && template.discord.replaceAll('{{discordEmojis}}', () => JSON.stringify(discordEmojis)),
      template.shared,
      hasImages && template.image,
    ].filter(Boolean).join('\n\n');
    return { chat, vision: template.vision };
  };
}

export function reloadPrompts(readSettings, { root = projectRoot, onError = () => {} } = {}) {
  let lastGood = loadPrompts(readSettings(), root);
  let lastError;
  return (...args) => {
    try {
      lastGood = loadPrompts(readSettings(), root);
      lastError = undefined;
    } catch (error) {
      if (error.message !== lastError) {
        lastError = error.message;
        onError(error);
      }
    }
    return lastGood(...args);
  };
}
