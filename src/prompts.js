import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));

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

export function loadPrompts(settings = {}, root = projectRoot) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('prompts must be an object in config.json.');
  }
  const { defaultFile = 'prompts/system.txt', channels = {} } = settings;
  if (!channels || typeof channels !== 'object' || Array.isArray(channels)) {
    throw new Error('prompts.channels must map Discord channel IDs to prompt files.');
  }
  const defaultPrompt = readPrompt(defaultFile, 'prompts.defaultFile', root);
  const overrides = new Map();
  for (const [id, file] of Object.entries(channels)) {
    if (!/^\d{17,20}$/.test(id)) throw new Error(`Invalid Discord channel ID in prompts.channels: ${id}`);
    overrides.set(id, readPrompt(file, `prompts.channels.${id}`, root));
  }
  return (channelId, parentChannelId, getOverride) => (
    getOverride?.(channelId) ?? overrides.get(channelId) ??
    getOverride?.(parentChannelId) ?? overrides.get(parentChannelId) ?? defaultPrompt
  );
}

export function reloadPrompts(readSettings, { root = projectRoot, onError = () => {} } = {}) {
  let lastGood = loadPrompts(readSettings(), root);
  let lastError;
  return (channelId, parentChannelId, getOverride) => {
    try {
      lastGood = loadPrompts(readSettings(), root);
      lastError = undefined;
    } catch (error) {
      if (error.message !== lastError) {
        lastError = error.message;
        onError(error);
      }
    }
    return lastGood(channelId, parentChannelId, getOverride);
  };
}
