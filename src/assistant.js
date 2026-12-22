import { isImageAttachment, readAttachments } from './attachments.js';
import { errorDetails } from './logging.js';
import { publicUrl, webUrl } from './providers.js';
import { loadPrompts } from './prompts.js';

function sourceFrom(item, limit) {
  const url = webUrl(item?.url);
  const text = String(item?.raw_content || item?.content || '').trim();
  if (!url || !text) return null;
  return { url: url.href, title: String(item.title || url.hostname).slice(0, 100), text: text.slice(0, limit) };
}

export function findUrls(text) {
  return [...String(text).matchAll(/https?:\/\/[^\s<>"`]+/gi)].map(match =>
    match[0].replace(/[.,!?:;]+$/, '').replace(/\)+$/, tail => {
      const body = match[0].slice(0, -tail.length);
      const balance = (body.match(/\(/g)?.length ?? 0) - (body.match(/\)/g)?.length ?? 0);
      return tail.slice(0, Math.max(0, balance));
    }));
}

function historySources(history) {
  const sources = new Map();
  let scanned = 0;
  for (const turn of history.recent()) {
    for (const source of JSON.parse(turn.sources)) {
      if (!sources.has(source.url)) sources.set(source.url, source);
    }
    if (sources.size >= 4 || ++scanned === 64) break;
  }
  return [...sources.values()].slice(0, 4);
}

function isDiscordMessage(url) {
  return /^https?:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/channels\//i.test(url);
}

function defineTool(name, description, properties) {
  return { type: 'function', function: {
    name, description, parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
  } };
}

const searchTool = defineTool('search_web', 'Find current or external information on the public web. Use once per turn.', {
  query: { type: 'string', description: 'A concise public search query, at most 400 characters.' },
});
const readTool = defineTool('read_links', 'Read public URLs supplied in the conversation or returned by search_web. Use when the page contents matter.', {
  urls: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
});
const imageTool = defineTool('send_image', 'When the user asks to see or receive a picture, search for a relevant web image to display with the Discord reply. Use once per turn.', {
  query: { type: 'string', description: 'Subject of the requested picture, up to 400 characters.' },
});
const maxToolRounds = 4;

export function createAssistant({ config, providers, history, validateUrl = publicUrl,
  getPrompt = loadPrompts(config.prompts) }) {
  const { limits, models } = config;

  return async function answerTurn({ request, signal, status, reasoning, answerDelta, log = () => {} }) {
    const { channel, text, files, quoted, author, discordEmojis } = request;
    const attachments = files.slice(0, limits.attachments);
    const images = attachments.filter(isImageAttachment);
    const standaloneImage = images.length > 0 && !text && !quoted;
    const { chat: system, vision: visionPrompt } = getPrompt(request.channelId, request.parentChannelId, undefined, {
      discordEmojis, hasImages: images.length > 0,
    });
    const contextHistory = standaloneImage ? null : history.snapshot(channel);
    const warnings = [...(request.warnings ?? [])];
    const urls = [...new Set(findUrls(`${text}\n${quoted ?? ''}`).filter(url => !isDiscordMessage(url)))];
    if (urls.length > limits.links) warnings.push(`Only the first ${limits.links} supplied web links are available to read.`);
    if (files.length > limits.attachments) warnings.push(`Only the first ${limits.attachments} attachments are available.`);
    const offered = new Set(urls.slice(0, limits.links).map(url => webUrl(url)?.href).filter(Boolean));
    const prior = contextHistory ? historySources(contextHistory) : [];
    const sources = new Map(prior.map((source, i) => [source.url, { ...source, index: i + 1 }]));
    const current = new Set();
    const opened = new Set();
    const tools = standaloneImage ? [] : [searchTool, readTool, imageTool];
    let imageAttempted = false;
    let imageUrl;
    const attachmentOptions = { question: text, providers, config, signal, status, reasoning, visionPrompt, log };
    const { notes: imageNotes, evidence: imageObservations } = await readAttachments({
      ...attachmentOptions, files: images,
    });
    warnings.push(...imageNotes);
    if (standaloneImage && !imageObservations.length) {
      return { answer: 'Mình chưa đọc được ảnh bạn vừa gửi.', warnings, sources: [] };
    }
    const { notes, evidence } = await readAttachments({
      ...attachmentOptions, files: attachments.filter(file => !isImageAttachment(file)),
    });
    warnings.push(...notes);

    function addSources(items, length) {
      return items.flatMap(item => {
        const source = sourceFrom(item, length);
        if (!source) return [];
        const previous = sources.get(source.url);
        const indexed = { ...(previous?.text.length > source.text.length ? previous : source),
          index: previous?.index ?? sources.size + 1 };
        sources.set(source.url, indexed);
        current.add(source.url);
        return [indexed];
      });
    }

    function reportFailure(error) {
      warnings.push(error);
      return { error };
    }

    let searched = false;
    async function search(query) {
      if (typeof query !== 'string' || !query.trim() || query.length > 400) {
        return { error: 'Provide a public search query of 1–400 characters.' };
      }
      if (searched) return { error: 'A web search was already attempted in this turn.' };
      searched = true;
      status('Searching the web…');
      try {
        const found = addSources(await providers.search(query.trim(), signal), 2600);
        return found.length ? { sources: found } : reportFailure('No web results were found.');
      } catch (error) {
        signal.throwIfAborted();
        log('tool.provider_failed', { tool: 'search_web', ...errorDetails(error) }, 'warn');
        return reportFailure(error.status === 429 || error.status === 432
          ? 'The web search service is rate limited.' : 'The web search service is unavailable.');
      }
    }

    async function sendImage(query) {
      if (typeof query !== 'string' || !query.trim() || query.length > 400) return { error: 'Provide an image search query of 1–400 characters.' };
      if (imageAttempted) return { error: 'Image search was already attempted.' };
      imageAttempted = true;
      status('Finding an image…');
      try {
        const candidates = await providers.searchImages(query.trim(), signal);
        for (const item of candidates.slice(0, 5)) {
          const url = webUrl(typeof item === 'string' ? item : item?.url);
          if (url?.protocol === 'https:' && url.href.length <= 2000 && await validateUrl(url.href, signal)) {
            imageUrl = url.href;
            return { result: 'The image will appear with your reply. Give a short caption.' };
          }
        }
        return reportFailure('No suitable image was found.');
      } catch (error) {
        signal.throwIfAborted();
        log('tool.provider_failed', { tool: 'send_image', ...errorDetails(error) }, 'warn');
        return reportFailure('Image search is unavailable.');
      }
    }

    async function readLinks(values) {
      if (!Array.isArray(values) || !values.length || values.length > 3 ||
          values.some(value => typeof value !== 'string' || value.length > 2048)) {
        return { error: 'Provide one to three public URLs from the conversation or search results.' };
      }
      if (opened.size >= limits.links) return { error: 'The link limit for this turn has been reached.' };
      const requested = [...new Set(values.map(value => webUrl(value)?.href))];
      const eligible = requested.filter(url => url && (offered.has(url) || sources.has(url)) && !opened.has(url))
        .slice(0, limits.links - opened.size);
      if (!eligible.length) return { error: 'No new public links from the conversation or search results were supplied.' };
      status('Reading the page…');
      for (const url of eligible) opened.add(url);
      const checked = await Promise.all(eligible.map(url => validateUrl(url, signal)));
      const valid = checked.filter(Boolean);
      const problems = eligible.flatMap((url, i) => checked[i] ? [] : [`Could not open ${new URL(url).hostname}.`]);
      if (!valid.length) return reportFailure(problems.join(' '));
      try {
        const extracted = await providers.extract(valid, signal);
        const found = addSources(extracted.results ?? [], 14000);
        for (const item of extracted.failed_results ?? []) {
          const host = webUrl(item.url)?.hostname;
          problems.push(`Could not read ${host ?? 'one of the supplied links'}. It may be unavailable or require sign-in.`);
        }
        if (!found.length && !problems.length) problems.push('No readable page content was returned.');
        warnings.push(...problems);
        return { sources: found, warnings: problems };
      } catch (error) {
        signal.throwIfAborted();
        log('tool.provider_failed', { tool: 'read_links', ...errorDetails(error) }, 'warn');
        warnings.push(...problems);
        return reportFailure(error.status === 429 || error.status === 432
          ? 'The web extraction service is rate limited.' : 'The web extraction service is unavailable.');
      }
    }

    async function runTool(call) {
      signal.throwIfAborted();
      let args;
      try {
        args = JSON.parse(call.function.arguments);
      } catch {
        return { error: 'Tool arguments must be valid JSON.' };
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return { error: 'Tool arguments must be a JSON object.' };
      }
      switch (call.function.name) {
        case 'send_image': return sendImage(args.query);
        case 'search_web': return search(args.query);
        case 'read_links': return readLinks(args.urls);
        default: return { error: 'This tool is unavailable.' };
      }
    }

    if (!text && !quoted && !evidence.length && !imageObservations.length && !offered.size) {
      return { answer: 'Send a question, public link, image, or supported document.', warnings, sources: [] };
    }
    const requestContent = {
      speaker: author, question: text || (images.length ? 'Describe the newly attached images.' : 'Describe the supplied material.'),
      quotedMessage: quoted || undefined,
      imageObservations: images.length ? imageObservations : undefined,
    };
    const input = JSON.stringify({
      ...requestContent, attachments: evidence,
      suppliedUrls: [...offered], sources: images.length ? undefined : [...sources.values()], caveats: warnings,
    });
    const messages = [
      { role: 'system', content: system },
      ...(contextHistory?.messages() ?? []),
      { role: 'user', content: input },
    ];
    const continuation = [];
    let model = models.chat;

    async function requestModel(options, round) {
      const fields = { model, round: round + 1 };
      const started = performance.now();
      log('model.started', fields);
      try {
        const result = await providers.generate({ ...options, model });
        log('model.completed', { ...fields, elapsedMs: Math.round(performance.now() - started),
          toolCalls: result.toolCalls.length });
        return result;
      } catch (error) {
        signal.throwIfAborted();
        log('model.failed', { ...fields, elapsedMs: Math.round(performance.now() - started),
          ...errorDetails(error) }, 'warn');
        throw error;
      }
    }

    async function generate(round) {
      const options = {
        messages: [...messages, ...continuation], maxTokens: limits.completionTokens, signal,
        temperature: models.chatTemperature, tools, toolChoice: round === maxToolRounds ? 'none' : 'auto',
        onReasoning: reasoning, onAnswer: answerDelta,
      };
      try {
        return await requestModel(options, round);
      } catch (error) {
        signal.throwIfAborted();
        if (!error.modelUnavailable || !models.chatFallback || model === models.chatFallback) throw error;
        log('model.fallback', { model, fallback: models.chatFallback, round: round + 1 });
        model = models.chatFallback;
        status('Switching to the backup model…');
        return requestModel(options, round);
      }
    }

    let answer;
    try {
      for (let round = 0; round <= maxToolRounds; round++) {
        status('Thinking…');
        const { content, toolCalls } = await generate(round);
        if (!toolCalls.length) {
          answer = content;
          break;
        }
        if (round === maxToolRounds) break;
        continuation.push({ role: 'assistant', content: content || null, tool_calls: toolCalls });
        for (const call of toolCalls) {
          const tool = tools.find(entry => entry.function.name === call.function.name)?.function.name ?? 'unknown';
          const started = performance.now();
          log('tool.started', { tool });
          const result = await runTool(call);
          log('tool.completed', { tool, elapsedMs: Math.round(performance.now() - started),
            outcome: result.error ? 'failed' : 'ok' });
          continuation.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      if (imageUrl) return { answer: 'Ảnh bạn yêu cầu đây.', imageUrl, warnings, sources: [] };
      if (error.contextLength || !current.size) throw error;
      return { answer: 'I retrieved the sources, but the answer service is unavailable.',
        warnings, sources: [...sources.values()].filter(source => current.has(source.url)) };
    }
    if (!answer) return { answer: imageUrl ? 'Ảnh bạn yêu cầu đây.' : 'I reached the tool limit before completing the answer.', imageUrl, warnings,
      sources: [...sources.values()].filter(source => current.has(source.url)) };
    const cited = new Set([...answer.matchAll(/\[(\d+)\]/g)].map(match => Number(match[1])));
    const visible = [...sources.values()].filter(source => current.has(source.url) || cited.has(source.index));
    const storedInput = JSON.stringify({ ...requestContent, attachments: evidence, sources: visible, caveats: warnings });
    return { answer, imageUrl, warnings, sources: visible, input: storedInput, stored: visible };
  };
}
