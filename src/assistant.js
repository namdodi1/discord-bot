import { isImageAttachment, readAttachments } from './attachments.js';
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

function defineTool(name, description, properties, required = Object.keys(properties)) {
  return { type: 'function', function: {
    name, description, parameters: { type: 'object', properties, required, additionalProperties: false },
  } };
}

const searchTool = defineTool('search_web', 'Find current or external information on the public web. Use once per turn.', {
  query: { type: 'string', description: 'A concise public search query, at most 400 characters.' },
});
const readTool = defineTool('read_links', 'Read public URLs supplied in the conversation or returned by search_web. Use when the page contents matter.', {
  urls: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
});
const visionTool = defineTool('inspect_images', 'Inspect image attachments in the current request and transcribe relevant visible text.', {
  indices: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 4 },
  question: { type: 'string', description: 'What visual details to look for in the given images.' },
}, ['indices']);
const imageTool = defineTool('send_image', 'When the user asks to see or receive a picture, search for a relevant web image to display with the Discord reply. Use once per turn.', {
  query: { type: 'string', description: 'Subject of the requested picture, up to 400 characters.' },
});
const maxToolRounds = 4;

export function createAssistant({ config, providers, history, validateUrl = publicUrl,
  getPrompt = loadPrompts(config.prompts) }) {
  const { limits, models } = config;

  return async function answerTurn({ request, signal, status, reasoning, answerDelta }) {
    const { channel, mode, text, files, quoted, author, discordEmojis } = request;
    let system = getPrompt(request.channelId, request.parentChannelId);
    if (discordEmojis) {
      system += '\n\nFormat replies for Discord. Use Discord Markdown when useful: bold, italics, headings, lists, quotes, links, spoiler tags, and fenced code blocks for code. Use Unicode emoji where natural. For custom emoji, copy an exact tag from this list outside of code spans: ' +
        JSON.stringify(discordEmojis) + '. Do not invent custom emoji tags.';
    }
    system += '\n\nUse retrieved material to answer. Omit citations, citation numbers such as [1], and source lists from the reply. Include links when they are requested as part of the answer.';
    const contextHistory = history.snapshot(channel);
    const warnings = [...(request.warnings ?? [])];
    const urls = mode === 'search' ? [] :
      [...new Set(request.url ? [request.url] : findUrls(`${text}\n${quoted ?? ''}`)
        .filter(url => !isDiscordMessage(url)))];
    if (urls.length > limits.links) warnings.push(`Only the first ${limits.links} supplied web links are available to read.`);
    if (files.length > limits.attachments) warnings.push(`Only the first ${limits.attachments} attachments are available.`);
    const offered = new Set(urls.slice(0, limits.links).map(url => webUrl(url)?.href).filter(Boolean));
    const prior = historySources(contextHistory);
    const sources = new Map(prior.map((source, i) => [source.url, { ...source, index: i + 1 }]));
    const current = new Set();
    const opened = new Set();
    const inspected = new Set();
    const images = new Map();
    const documents = files.slice(0, limits.attachments).filter((file, index) => {
      if (!isImageAttachment(file)) return true;
      images.set(index + 1, file);
      return false;
    });
    const tools = [searchTool, readTool, imageTool, ...(images.size ? [visionTool] : [])];
    let imageAttempted = false;
    let imageUrl;
    const { notes, evidence } = await readAttachments({
      files: documents, question: text, providers, config, signal, status, reasoning,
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
      } catch {
        signal.throwIfAborted();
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
        warnings.push(...problems);
        return reportFailure(error.status === 429 || error.status === 432
          ? 'The web extraction service is rate limited.' : 'The web extraction service is unavailable.');
      }
    }

    async function inspect(indices, question) {
      if (!Array.isArray(indices) || !indices.length || indices.length > limits.attachments ||
          indices.some(index => !Number.isInteger(index) || !images.has(index)) ||
          (question !== undefined && (typeof question !== 'string' || question.length > 500))) {
        return { error: 'Provide valid image attachment indices and an optional short question.' };
      }
      const selected = [...new Set(indices)].filter(index => !inspected.has(index));
      if (!selected.length) return { error: 'These images were already inspected in this turn.' };
      for (const index of selected) inspected.add(index);
      const result = await readAttachments({
        files: selected.map(index => images.get(index)), question: question?.trim() || text,
        providers, config, signal, status, reasoning,
      });
      evidence.push(...result.evidence);
      warnings.push(...result.notes);
      return { observations: result.evidence, warnings: result.notes };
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
        case 'inspect_images': return inspect(args.indices, args.question);
        default: return { error: 'This tool is unavailable.' };
      }
    }

    if (mode === 'search') await search(text);
    if (mode === 'read') {
      if (offered.size) await readLinks([...offered]);
      else reportFailure('Provide a public HTTP or HTTPS link.');
    }
    if ((mode === 'read' || mode === 'search') && !current.size) {
      return { answer: mode === 'read' ? 'I could not read that page.' : 'I could not retrieve search results.',
        warnings, sources: [] };
    }
    if (!text && !quoted && !evidence.length && !images.size && !offered.size && !current.size) {
      return { answer: 'Send a question, public link, image, or supported document.', warnings, sources: [] };
    }
    const requestContent = {
      speaker: author, question: text || 'Describe the supplied material.',
      quotedMessage: quoted || undefined,
    };
    const input = JSON.stringify({
      ...requestContent, attachments: evidence,
      imageAttachments: [...images].map(([index, file]) => ({ index, name: file.name })),
      suppliedUrls: [...offered], sources: [...sources.values()], caveats: warnings,
    });
    const messages = [
      { role: 'system', content: system },
      ...contextHistory.messages(),
      { role: 'user', content: input },
    ];
    const continuation = [];

    let answer;
    try {
      for (let round = 0; round <= maxToolRounds; round++) {
        status('Thinking…');
        const { content, toolCalls } = await providers.generate({
          model: models.chat, messages: [...messages, ...continuation], maxTokens: limits.completionTokens, signal,
          temperature: models.chatTemperature, tools, toolChoice: round === maxToolRounds ? 'none' : 'auto',
          onReasoning: reasoning, onAnswer: answerDelta,
        });
        if (!toolCalls.length) {
          answer = content;
          break;
        }
        if (round === maxToolRounds) break;
        continuation.push({ role: 'assistant', content: content || null, tool_calls: toolCalls });
        for (const call of toolCalls) {
          const result = await runTool(call);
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
