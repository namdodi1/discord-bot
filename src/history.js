import { DatabaseSync } from 'node:sqlite';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Tokenizer } from '@huggingface/tokenizers';

const tokenizerBase = 'https://huggingface.co/nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-NVFP4/resolve/02462641f13d3af838b904f48195b9bb8a1e4ebc/';

export async function loadTokenizer(fetcher = fetch) {
  const files = await Promise.all(['tokenizer.json', 'tokenizer_config.json'].map(async file => {
    const response = await fetcher(tokenizerBase + file, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error('Could not download the pinned Nemotron tokenizer.');
    return response.json();
  }));
  const tokenizer = new Tokenizer(...files);
  return text => tokenizer.tokenize(text).length;
}

export async function openHistory(path) {
  if (path !== ':memory:') await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS turns (
      seq INTEGER PRIMARY KEY,
      channel TEXT NOT NULL,
      id TEXT NOT NULL,
      input TEXT NOT NULL,
      answer TEXT NOT NULL,
      sources TEXT NOT NULL,
      tokens INTEGER NOT NULL,
      UNIQUE (channel, id)
    );
    CREATE INDEX IF NOT EXISTS turns_channel ON turns (channel, seq);
    CREATE TABLE IF NOT EXISTS channel_prompts (
      channel TEXT PRIMARY KEY,
      prompt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_reasoning (
      channel TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      truncated INTEGER NOT NULL,
      url TEXT
    );
  `);
  const recent = db.prepare('SELECT * FROM turns WHERE channel = ? AND seq <= ? ORDER BY seq DESC');
  const latest = db.prepare('SELECT seq FROM turns WHERE channel = ? ORDER BY seq DESC LIMIT 1');
  const insert = db.prepare(
    'INSERT INTO turns (channel, id, input, answer, sources, tokens) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (channel, id) DO NOTHING',
  );
  const reset = db.prepare('DELETE FROM turns WHERE channel = ?');
  const find = db.prepare('SELECT 1 FROM turns WHERE channel = ? AND id = ?');
  const getPrompt = db.prepare('SELECT prompt FROM channel_prompts WHERE channel = ?');
  const setPrompt = db.prepare(
    'INSERT INTO channel_prompts (channel, prompt) VALUES (?, ?) ON CONFLICT (channel) DO UPDATE SET prompt = excluded.prompt',
  );
  const clearPrompt = db.prepare('DELETE FROM channel_prompts WHERE channel = ?');
  const getReasoning = db.prepare('SELECT text, truncated, url FROM channel_reasoning WHERE channel = ?');
  const setReasoning = db.prepare(`
    INSERT INTO channel_reasoning (channel, text, truncated, url) VALUES (?, ?, ?, ?)
    ON CONFLICT (channel) DO UPDATE SET text = excluded.text, truncated = excluded.truncated, url = excluded.url
  `);
  const clearReasoning = db.prepare('DELETE FROM channel_reasoning WHERE channel = ?');
  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const save = (channel, id, input, answer, sources, tokens) =>
    insert.run(channel, id, input, answer, JSON.stringify(sources), tokens);
  function snapshot(channel) {
    const lastSequence = latest.get(channel)?.seq ?? 0;
    return { recent: () => recent.iterate(channel, lastSequence) };
  }
  return {
    recent: channel => snapshot(channel).recent(),
    snapshot,
    has: (channel, id) => Boolean(find.get(channel, id)),
    save,
    saveReply: (channel, id, reply, reasoning) => transaction(() => {
      if (reply.input && !save(channel, id, reply.input, reply.answer, reply.stored, reply.tokens).changes) return;
      if (reasoning.text) {
        setReasoning.run(channel, reasoning.text, Number(reasoning.truncated), reasoning.url ?? null);
      } else {
        clearReasoning.run(channel);
      }
    }),
    getReasoning: channel => getReasoning.get(channel),
    reset: channel => transaction(() => {
      clearReasoning.run(channel);
      return reset.run(channel);
    }),
    getPromptOverride: channel => getPrompt.get(channel)?.prompt,
    setPromptOverride: (channel, prompt) => setPrompt.run(channel, prompt),
    clearPromptOverride: channel => Boolean(clearPrompt.run(channel).changes),
    close: () => db.close(),
  };
}

export function buildContext({ history, channel, system, input, count, limits, reduced = false,
  continuation = [], extraTokens = 0 }) {
  const budget = limits.contextTokens - limits.completionTokens - 128;
  const used = count(system) + count(input) + 32 + extraTokens +
    (continuation.length ? count(JSON.stringify(continuation)) + 16 * continuation.length : 0);
  if (used > budget) {
    throw new Error('This request exceeds the context budget. Try smaller attachments or fewer links.');
  }
  const historyBudget = reduced ? Math.floor((budget - used) / 4) : budget - used;
  const turns = [];
  let remaining = historyBudget;
  for (const turn of history.recent(channel)) {
    if (turn.tokens > remaining) break;
    remaining -= turn.tokens;
    turns.push(turn);
  }
  const messages = [{ role: 'system', content: system }];
  for (const turn of turns.reverse()) {
    messages.push({ role: 'user', content: turn.input }, { role: 'assistant', content: turn.answer });
  }
  messages.push({ role: 'user', content: input }, ...continuation);
  return { messages, turns };
}
