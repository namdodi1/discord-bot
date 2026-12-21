import { lookup } from 'node:dns/promises';
import ipaddr from 'ipaddr.js';

const nim = 'https://integrate.api.nvidia.com/v1/chat/completions';
const tavily = 'https://api.tavily.com';

export class ProviderError extends Error {
  constructor(provider, status, code = '', options) {
    super(`${provider} request failed (${status}).`, options);
    this.provider = provider;
    this.status = status;
    this.contextLength = status === 413 ||
      ([400, 422].includes(status) && /context.length|context window|maximum context|too many tokens|input.*too long|prompt.*too long|reduce.*tokens/i.test(code));
    this.modelDegraded = provider === 'NVIDIA' && status === 400 && /\bDEGRADED function cannot be invoked\b/i.test(code);
    this.modelUnavailable = provider === 'NVIDIA' && !this.contextLength && (
      [408, 429, 432].includes(status) || (status >= 500 && status < 600) ||
      this.modelDegraded
    );
  }
}

export async function* readEvents(body) {
  let pending = '';
  const decoder = new TextDecoder();
  try {
    for await (const chunk of body) {
      pending += decoder.decode(chunk, { stream: true });
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(pending))) {
        const event = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart()).join('\n');
        if (data === '[DONE]') return;
        if (data) yield JSON.parse(data);
      }
      if (pending.length > 2000000) break;
    }
  } catch (cause) {
    throw new ProviderError('NVIDIA', 502, '', { cause });
  }
  throw new ProviderError('NVIDIA', 502);
}

export function createProviders(secrets, fetcher = fetch) {
  async function post(url, key, data, signal, provider) {
    let response;
    try {
      response = await fetcher(url, {
        method: 'POST', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
    } catch (error) {
      if (provider !== 'NVIDIA') throw error;
      signal?.throwIfAborted();
      throw new ProviderError(provider, 502, '', { cause: error });
    }
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw new ProviderError(provider, response.status,
        `${error?.error?.code ?? ''} ${error?.error?.message ?? error?.detail ?? error?.message ?? ''}`);
    }
    return response;
  }
  return {
    async generate({ model, messages, maxTokens, temperature, signal, onReasoning, onAnswer,
      tools, toolChoice = 'auto', thinking = true }) {
      const response = await post(nim, secrets.NVIDIA_API_KEY, {
        model, messages, max_tokens: maxTokens, stream: true,
        ...(temperature === undefined ? {} : { temperature }),
        reasoning_effort: thinking ? 'high' : 'none',
        ...(tools?.length && { tools, tool_choice: toolChoice }),
        chat_template_kwargs: {
          enable_thinking: thinking,
          ...(tools?.length && { force_nonempty_content: true }),
        },
      }, signal, 'NVIDIA');
      let answer = '';
      let truncated = false;
      const calls = new Map();
      for await (const event of readEvents(response.body)) {
        if (event.error) throw new ProviderError('NVIDIA', Number(event.error.code) || 400,
          `${event.error.code ?? ''} ${event.error.message ?? ''}`);
        const choice = event.choices?.[0];
        if (typeof choice?.delta?.reasoning_content === 'string') {
          onReasoning?.(choice.delta.reasoning_content);
        }
        for (const delta of choice?.delta?.tool_calls ?? []) {
          if (!Number.isInteger(delta.index) || delta.index < 0 || delta.index >= 16) {
            throw new Error('NVIDIA returned an invalid tool call index.');
          }
          const call = calls.get(delta.index) ?? {
            id: '', type: 'function', function: { name: '', arguments: '' },
          };
          if (delta.id) call.id = delta.id;
          call.function.name += delta.function?.name ?? '';
          call.function.arguments += delta.function?.arguments ?? '';
          if (call.function.arguments.length > 16384) throw new Error('NVIDIA returned oversized tool arguments.');
          calls.set(delta.index, call);
        }
        if (typeof choice?.delta?.content === 'string' && choice.delta.content) {
          answer += choice.delta.content;
          if (!calls.size) onAnswer?.(choice.delta.content);
        }
        truncated ||= choice?.finish_reason === 'length';
      }
      const toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
      if (toolCalls.some(call => !call.id || !call.function.name) ||
          new Set(toolCalls.map(call => call.id)).size !== toolCalls.length) {
        throw new Error('NVIDIA returned incomplete tool calls.');
      }
      if (!answer.trim() && !toolCalls.length) throw new ProviderError('NVIDIA', 502);
      const content = answer.trim() + (truncated && !toolCalls.length ? '\n\n_Response reached the generation limit._' : '');
      return { content, toolCalls };
    },
    async extract(urls, signal) {
      const response = await post(`${tavily}/extract`, secrets.TAVILY_API_KEY, {
        urls, extract_depth: 'basic', format: 'text', include_images: false, timeout: 15,
      }, signal, 'Tavily');
      return response.json();
    },
    async searchImages(query, signal) {
      const response = await post(`${tavily}/search`, secrets.TAVILY_API_KEY, {
        query, search_depth: 'basic', include_images: true, safe_search: true, max_results: 4,
      }, signal, 'Tavily');
      return (await response.json()).images ?? [];
    },
    async search(query, signal) {
      const response = await post(`${tavily}/search`, secrets.TAVILY_API_KEY, {
        query, search_depth: 'basic', max_results: 4, auto_parameters: false,
        include_answer: false, include_raw_content: false,
      }, signal, 'Tavily');
      return (await response.json()).results ?? [];
    },
  };
}

export function webUrl(value) {
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
        url.port || !url.hostname.includes('.') || url.hostname.endsWith('.') ||
        ipaddr.isValid(url.hostname.replace(/^\[|\]$/g, '')) ||
        /(?:^|\.)(localhost|local|internal|test|invalid|onion)$/.test(url.hostname)) return null;
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

export async function publicUrl(value, signal, resolve = lookup) {
  const url = webUrl(value);
  if (!url) return null;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
  deadline.throwIfAborted();
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(deadline.reason);
    deadline.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const records = await Promise.race([resolve(url.hostname, { all: true }), cancelled]);
    return records.length && records.every(({ address }) => ipaddr.process(address).range() === 'unicast')
      ? url.href : null;
  } catch {
    signal.throwIfAborted();
    return null;
  } finally {
    deadline.removeEventListener('abort', onAbort);
  }
}
