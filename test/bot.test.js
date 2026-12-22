import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { ChannelType, Collection, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { createAssistant } from '../src/assistant.js';
import { readAttachments } from '../src/attachments.js';
import { commands } from '../src/commands.js';
import { attachBot } from '../src/discord-bot.js';
import { extractDocx } from '../src/documents.js';
import { openHistory } from '../src/history.js';
import { formatDiscordText, previewEdits, splitMessage } from '../src/presentation.js';
import { loadPrompts, reloadPrompts } from '../src/prompts.js';
import { createProviders, ProviderError, publicUrl } from '../src/providers.js';

const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
const signal = () => new AbortController().signal;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR6EAAAAASUVORK5CYII=';

test('/status privately reports context for the current thread only', async t => {
  const names = commands.map(command => command.name);
  assert.ok(names.includes('status'));
  assert.ok(names.includes('Ask AI'));
  for (const name of ['ask', 'read', 'search']) assert.ok(!names.includes(name));

  const history = await openHistory(':memory:');
  t.after(() => history.close());
  history.save('guild:parent', 'one', 'x'.repeat(4000), 'Parent reply', []);
  history.save('guild:thread', 'two', 'hỏi', 'đáp', []);
  const client = new EventEmitter();
  client.ws = { ping: 25 };
  client.isReady = () => true;
  attachBot({ client, history, config: { ...config, discord: { guildId: 'guild', autoReplyChannelIds: [] } },
    getPrompt(channelId, parentId) {
      assert.equal(channelId, 'thread');
      assert.equal(parentId, 'parent');
      return 'System';
    },
    answerTurn: () => assert.fail('/status should only use local data'),
  });
  const { promise, resolve } = Promise.withResolvers();
  client.emit('interactionCreate', {
    guildId: 'guild', channelId: 'thread',
    channel: { type: ChannelType.PublicThread, parentId: 'parent', isThread: () => true },
    isChatInputCommand: () => true, commandName: 'status', reply: resolve,
  });
  const result = await promise;
  assert.ok(result.flags & MessageFlags.Ephemeral);
  assert.match(result.content, /Online · 25 ms/);
  assert.match(result.content, /Saved turns here: 1/);
  assert.match(result.content, /Context estimate: ~4 tokens/);
  assert.match(result.content, /Active requests: 0 here · 0\/2 bot-wide/);
});

test('long whitespace runs finish splitting and preserve the surrounding text', () => {
  // A subprocess deadline also catches a synchronous splitter that stops making progress.
  const moduleUrl = new URL('../src/presentation.js', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { splitMessage } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(splitMessage('start' + ' '.repeat(8000) + 'end')));
  `], { encoding: 'utf8', timeout: 3000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const chunks = JSON.parse(result.stdout);
  assert.equal(chunks.join('').replaceAll(' ', ''), 'startend');
  assert.ok(chunks.every(chunk => chunk.trim() && chunk.length <= 2000));
});

test('Discord mentions resolve message links and report unavailable references', { timeout: 9000 }, async t => {
  const history = await openHistory(':memory:');
  t.after(() => history.close());
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  const calls = [];
  attachBot({ client, history, config: { ...config, discord: { guildId: '1', autoReplyChannelIds: [] },
    limits: { ...config.limits, concurrentTurns: 8 } }, async answerTurn({ request }) {
    calls.push(request);
    return { answer: 'OK', warnings: request.warnings };
  } });
  const results = await Promise.all(['2/11', '2/12', '2/13', '2/14', '3/15'].map(path => {
    const { promise, resolve } = Promise.withResolvers();
    client.emit('messageCreate', {
      id: path, author: { id: path }, content: '<@bot> Summarize https://discord.com/channels/1/' + path,
      attachments: new Map(), mentions: { users: new Set(['bot']) },
      guildId: '1', channelId: '2', channel: { type: ChannelType.GuildText, messages: {
        async fetch({ message }) {
          if (message === '12') throw new Error('Missing');
          return { id: message, channelId: '2', content: message === '11' ? 'quoted text' : '',
            attachments: message === '14' ? new Map([['f', { id: 'f', name: 'file.txt' }]]) : new Map() };
        },
      } },
      reply: async () => ({ edit: async update => { if (!update.components.length) resolve(update.content); } }),
    });
    return promise;
  }));
  assert.equal(results[0], 'OK');
  assert.match(results[1], /A referenced Discord message was deleted or is unavailable/);
  assert.match(results[2], /The referenced message has no readable content/);
  assert.equal(results[3], 'OK');
  assert.match(results[4], /Forward the message here to include content from another channel/);
  assert.equal(calls.length, 5);
  assert.ok(calls.some(request => request.quoted.includes('quoted text')));
  assert.ok(calls.some(request => request.files[0]?.id === 'f'));
  await sleep(0);
});

test('a failed follow-up keeps the first part and marks the incomplete reply', { timeout: 6000 }, async t => {
  const history = await openHistory(':memory:');
  t.after(() => history.close());
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  const updates = [];
  const logs = [];
  const { promise, resolve } = Promise.withResolvers();
  attachBot({ client, history, config: { ...config, discord: { guildId: '1', autoReplyChannelIds: [] } },
    logger: (event, fields, level) => logs.push({ event, ...fields, level }),
    answerTurn: async () => ({ answer: 'x'.repeat(5000), input: 'input', stored: [], warnings: [] }) });
  let follows = 0;
  client.emit('messageCreate', {
    id: 'request', author: { id: 'user' }, guildId: '1', channelId: '2', content: '<@bot> Question',
    attachments: new Map(), mentions: { users: new Set(['bot']) },
    channel: { type: ChannelType.GuildText, send: async () => {
      if (++follows === 2) throw Object.assign(new Error('Delivery failed with private content'), { code: 50013 });
    } },
    reply: async original => {
      updates.push(original);
      return { edit: async update => { updates.push(update); if (update.content.includes('2/3')) resolve(); } };
    },
  });
  await promise;
  await sleep(0);
  assert.ok(updates.at(-1).content.startsWith(updates[1].content));
  assert.ok(updates.at(-1).content.length <= 2000);
  assert.deepEqual(updates.at(-1).components, []);
  assert.equal(history.has('1:2', 'request'), false);
  assert.deepEqual(logs.filter(entry => entry.event === 'discord.follow_up_failed').map(entry =>
    [entry.requestId, entry.channelId, entry.level, entry.code, entry.sent, entry.total]),
  [['request', '2', 'warn', 50013, 2, 3]]);
  assert.ok(!JSON.stringify(logs).includes('private content'));
  assert.ok(!JSON.stringify(logs).includes('Question'));
});

test('each request uses its channel prompt, inherited thread prompt, or the default file', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nim-prompts-'));
  const history = await openHistory(':memory:');
  t.after(async () => {
    history.close();
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([
    writeFile(join(root, 'default.txt'), 'Default prompt.\n'),
    writeFile(join(root, 'channel.txt'), 'Channel prompt with Vietnamese text: chào bạn.\n'),
    writeFile(join(root, 'thread.txt'), 'Thread prompt.\n'),
  ]);
  const channel = '1566804908869427262';
  const thread = '1566804908869427263';
  const other = '1566804908869427264';
  const settings = {
    defaultFile: 'default.txt',
    channels: { [channel]: 'channel.txt', [thread]: 'thread.txt' },
  };
  const getPrompt = loadPrompts(settings, root);
  const seen = [];
  const answerTurn = createAssistant({ config, history, getPrompt, providers: {
    async generate({ messages }) {
      seen.push(messages[0]);
      return { content: 'Reply.', toolCalls: [] };
    },
  } });
  for (const [channelId, parentChannelId] of [[other], [channel], [other, channel], [thread, channel]]) {
    await answerTurn({
      request: { channel: 'guild:' + channelId, channelId, parentChannelId, text: 'Hello', files: [] },
      status() {}, reasoning() {}, signal: signal(),
    });
  }
  assert.deepEqual(seen.map(({ role }) => role), ['system', 'system', 'system', 'system']);
  assert.deepEqual(seen.map(({ content }) => content.split('\n\n')[0]), [
    'Default prompt.', 'Channel prompt with Vietnamese text: chào bạn.',
    'Channel prompt with Vietnamese text: chào bạn.', 'Thread prompt.',
  ]);
  assert.throws(() => loadPrompts({ ...settings, channels: { [channel]: 'missing.txt' } }, root),
    /Could not read the prompt file configured in prompts\.channels/);
});

test('system.txt supplies all prompt sections and reloads them together', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nim-system-template-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'prompts'));
  const path = join(root, 'prompts', 'system.txt');
  const template = 'Default prompt.\n[discord]\nEmoji: {{discordEmojis}}.\n[shared]\nShared prompt.\n' +
    '[image]\nAttached image prompt.\n[vision]\nVision prompt.';
  await writeFile(path, template);
  const getPrompt = reloadPrompts(() => ({}), { root });
  assert.equal(getPrompt('channel'), 'Default prompt.');
  assert.deepEqual(getPrompt('channel', undefined, undefined, {}), {
    chat: 'Default prompt.\n\nShared prompt.', vision: 'Vision prompt.',
  });
  const getOverride = () => 'Custom prompt.';
  const context = { discordEmojis: ['<:wave:123>'], hasImages: true };
  const selected = getPrompt('channel', undefined, getOverride, context);
  assert.deepEqual(selected, {
    chat: 'Custom prompt.\n\nEmoji: ["<:wave:123>"].\n\nShared prompt.\n\nAttached image prompt.',
    vision: 'Vision prompt.',
  });
  await writeFile(path, 'Incomplete edit.');
  assert.deepEqual(getPrompt('channel', undefined, getOverride, context), selected);
  await writeFile(path, template.replace('Vision prompt.', 'Updated vision prompt.'));
  assert.deepEqual(getPrompt('channel', undefined, getOverride, context), {
    ...selected, vision: 'Updated vision prompt.',
  });
});

test('saved prompt edits and channel mapping changes reload during the same bot run', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nim-prompt-reload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const channel = '1566804908869427262';
  const settingsPath = join(root, 'config.json');
  const defaultPath = join(root, 'system.txt');
  const overridePath = join(root, 'channel.txt');
  const saveSettings = channels => writeFile(settingsPath, JSON.stringify({
    prompts: { defaultFile: 'system.txt', channels },
  }));
  await Promise.all([writeFile(defaultPath, 'First prompt.'), writeFile(overridePath, 'Channel prompt.'),
    saveSettings({})]);
  const errors = [];
  const getPrompt = reloadPrompts(() => JSON.parse(readFileSync(settingsPath, 'utf8')).prompts, {
    root, onError: error => errors.push(error.message),
  });

  assert.equal(getPrompt(channel), 'First prompt.');
  await writeFile(defaultPath, 'Saved edit.');
  assert.equal(getPrompt(channel), 'Saved edit.');
  await saveSettings({ [channel]: 'channel.txt' });
  assert.equal(getPrompt(channel), 'Channel prompt.');
  await writeFile(overridePath, '');
  assert.equal(getPrompt(channel), 'Channel prompt.');
  assert.equal(getPrompt(channel), 'Channel prompt.');
  assert.equal(errors.length, 1);
  await writeFile(overridePath, 'Updated channel prompt.');
  assert.equal(getPrompt(channel), 'Updated channel prompt.');
  await writeFile(settingsPath, '{');
  assert.equal(getPrompt(channel), 'Updated channel prompt.');
  await saveSettings({});
  assert.equal(getPrompt(channel), 'Saved edit.');
});

test('Discord administrators can privately view, edit, and reset a channel override', { timeout: 6000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'nim-discord-prompts-'));
  const path = join(root, 'bot.sqlite');
  const history = await openHistory(path);
  t.after(async () => {
    history.close();
    await rm(root, { recursive: true, force: true });
  });
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  await writeFile(join(root, 'system.txt'), 'Default prompt for the test server.');
  const getFilePrompt = loadPrompts({ defaultFile: 'system.txt' }, root);
  const getPrompt = (id, parentId) =>
    getFilePrompt(id, parentId, channel => channel && history.getPromptOverride('guild:' + channel));
  attachBot({ client, history, getPrompt, config: { ...config,
    discord: { guildId: 'guild', autoReplyChannelIds: [] },
  }, answerTurn: () => assert.fail('Managing prompts should not call the model.') });

  function interact({ id, user = 'admin', admin = true, action, customId, text, channelId = 'channel' }) {
    const replies = new EventEmitter();
    const result = once(replies, 'result').then(([value]) => value);
    client.emit('interactionCreate', {
      id, guildId: 'guild', channelId, channel: { type: ChannelType.GuildText },
      user: { id: user }, memberPermissions: { has: flag => admin && flag === PermissionFlagsBits.Administrator },
      isChatInputCommand: () => !!action, commandName: 'prompt',
      options: { getSubcommand: () => action, getAttachment: () => null },
      isMessageContextMenuCommand: () => false, isButton: () => false,
      isModalSubmit: () => !!customId, isStringSelectMenu: () => false,
      customId, fields: { getTextInputValue: () => text },
      reply: async message => replies.emit('result', message),
      showModal: async modal => replies.emit('result', modal.toJSON()),
    });
    return result;
  }
  const view = await interact({ id: 'view-first', action: 'view' });
  assert.equal(view.flags, MessageFlags.Ephemeral);
  assert.match(view.content, /Default prompt for the test server/);
  const denied = await interact({ id: 'denied', action: 'edit', admin: false });
  assert.match(denied.content, /administrators/);
  const modal = await interact({ id: 'edit', action: 'edit' });
  assert.equal(modal.components[0].component.value, 'Default prompt for the test server.');
  const rejected = await interact({ id: 'other', customId: modal.custom_id, text: 'Wrong channel.', channelId: 'other' });
  assert.match(rejected.content, /expired/);
  const saved = await interact({ id: 'submit', customId: modal.custom_id, text: '  A new channel prompt.  ' });
  assert.equal(saved.flags, MessageFlags.Ephemeral);
  assert.match(saved.content, /saved/);
  assert.equal(getPrompt('channel'), 'A new channel prompt.');
  assert.equal(getPrompt('thread', 'channel'), 'A new channel prompt.');
  assert.equal(getPrompt('other'), getFilePrompt('other'));
  const restarted = await openHistory(path);
  assert.equal(restarted.getPromptOverride('guild:channel'), 'A new channel prompt.');
  restarted.close();
  const stale = await interact({ id: 'stale', action: 'edit' });
  const cleared = await interact({ id: 'reset', action: 'reset' });
  assert.match(cleared.content, /removed/);
  const conflict = await interact({ id: 'late', customId: stale.custom_id, text: 'Stale replacement.' });
  assert.match(conflict.content, /changed while you were editing/);
  assert.equal(getPrompt('channel'), getFilePrompt('channel'));
});

test('NVIDIA SSE reads separate answer and reasoning deltas across chunk boundaries', async () => {
  const pieces = [
    'data: {"choices":[{"delta":{"reasoning_con',
    'tent":"Compare sources."}}]}\r\n\r',
    '\n: keepalive\n\ndata: {"choices":[{"delta":{"content":"Done"}}]}\n\n',
    'data: [DONE]\n\n',
  ];
  const stream = new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece));
      controller.close();
    },
  });
  const providers = createProviders({ NVIDIA_API_KEY: 'test-only' }, async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.stream, true);
    assert.equal(body.reasoning_effort, 'high');
    assert.equal(body.chat_template_kwargs.enable_thinking, true);
    assert.equal(body.chat_template_kwargs.medium_effort, undefined);
    return new Response(stream);
  });
  const deltas = [];
  const answerDeltas = [];
  const reply = await providers.generate({
    model: config.models.chat, messages: [], maxTokens: 1000, signal: signal(),
    onReasoning: delta => deltas.push(delta),
    onAnswer: delta => answerDeltas.push(delta),
  });
  assert.deepEqual(reply, { content: 'Done', toolCalls: [] });
  assert.deepEqual(deltas, ['Compare sources.']);
  assert.deepEqual(answerDeltas, ['Done']);
});

test('native SSE tool deltas assemble by index and only reasoning reaches the preview', async () => {
  const events = [
    { delta: { reasoning_content: 'I should check the web.' } },
    { delta: { tool_calls: [{ index: 0, id: 'call_search', type: 'function',
      function: { name: 'search_web', arguments: '{"query":' } }] } },
    { delta: { tool_calls: [{ index: 0, function: { arguments: '"current release"}' } }] } },
    { delta: {}, finish_reason: 'tool_calls' },
  ];
  const sse = events.map(choice => 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n').join('') +
    'data: [DONE]\n\n';
  const tools = [{ type: 'function', function: { name: 'search_web' } }];
  const providers = createProviders({}, async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.deepEqual(body.tools, tools);
    assert.equal(body.tool_choice, 'auto');
    assert.equal(body.chat_template_kwargs.force_nonempty_content, true);
    return new Response(sse);
  });
  const reasoning = [];
  const answer = await providers.generate({
    tools, signal: signal(), onReasoning: delta => reasoning.push(delta),
    onAnswer: () => assert.fail('Tool deltas must stay out of the answer preview.'),
  });
  assert.equal(answer.content, '');
  assert.deepEqual(answer.toolCalls, [{
    id: 'call_search', type: 'function', function: { name: 'search_web', arguments: '{"query":"current release"}' },
  }]);
  assert.deepEqual(reasoning, ['I should check the web.']);
});

test('NVIDIA classifies rate limits and context errors without exposing error bodies', async () => {
  for (const [status, contextLength, modelUnavailable] of [[429, false, true], [400, true, false], [401, false, false]]) {
    const providers = createProviders({}, async () => Response.json({
      error: { message: 'maximum context length', code: 'example' },
    }, { status }));
    await assert.rejects(providers.generate({ signal: signal() }), error =>
      error.status === status && error.contextLength === contextLength &&
      error.modelUnavailable === modelUnavailable && !error.message.includes('maximum'));
  }
});

test('chat falls back on NVIDIA outages and retries Ultra on the next turn', async t => {
  const history = await openHistory(':memory:');
  t.after(() => history.close());
  const { chat, chatFallback } = config.models;
  const requests = [];
  const logs = [];
  let searches = 0;
  const event = delta => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
  const done = 'data: [DONE]\n\n';
  const providers = createProviders({}, async (url, options) => {
    const body = JSON.parse(options.body);
    if (url === 'https://api.tavily.com/search') {
      searches++;
      return Response.json({ results: [] });
    }
    requests.push(body);
    switch (requests.length) {
      case 1:
        return Response.json({ detail: "Function id 'private-id': DEGRADED function cannot be invoked" }, { status: 400 });
      case 3:
        return new Response(event({ content: 'Discarded partial answer' }));
      case 4:
        return new Response(event({ tool_calls: [{ index: 0, id: 'search',
          function: { name: 'search_web', arguments: '{"query":"example"}' },
        }] }) + done);
      default:
        return new Response(event({ content: body.model === chat ? 'Ultra reply' : 'Backup reply' }) + done);
    }
  });
  const answerTurn = createAssistant({ config, history, providers });
  let preview = '';
  const turn = {
    request: { channel: 'channel', text: 'Test query', files: [] }, signal: signal(),
    status() { preview = ''; },
    answerDelta(delta) { preview += delta; },
    log: (event, fields) => logs.push({ event, ...fields }),
  };
  assert.equal((await answerTurn(turn)).answer, 'Backup reply');
  assert.equal((await answerTurn(turn)).answer, 'Backup reply');
  assert.equal(preview, 'Backup reply');
  assert.equal((await answerTurn(turn)).answer, 'Ultra reply');
  assert.deepEqual(requests.map(request => request.model), [chat, chatFallback, chat, chatFallback, chatFallback, chat]);
  assert.deepEqual(requests[1].messages, requests[0].messages);
  assert.deepEqual(requests[3].messages, requests[2].messages);
  assert.equal(requests[4].messages.at(-1).role, 'tool');
  assert.equal(searches, 1);
  assert.ok(logs.some(entry => entry.event === 'model.failed' && entry.model === chat &&
    entry.status === 400 && entry.modelDegraded === true));
  assert.ok(logs.some(entry => entry.event === 'model.fallback' && entry.fallback === chatFallback));
  assert.ok(logs.some(entry => entry.event === 'tool.completed' && entry.tool === 'search_web'));
  for (const value of ['private-id', 'Test query', 'example', 'Backup reply']) {
    assert.ok(!JSON.stringify(logs).includes(value));
  }
});

test('preview coalesces reasoning edits, clears tool stages, and never edits after closing', async () => {
  const edits = [];
  const preview = previewEdits({ edit: async text => edits.push(text), interval: 20 });
  preview.reasoning('x'.repeat(1200));
  preview.reasoning('new');
  await sleep(45);
  assert.equal(edits.length, 1);
  assert.match(edits[0], /x{997}new/);
  preview.status('Reading the page…');
  await sleep(45);
  assert.equal(edits[1], '**Reading the page…**');
  await preview.close();
  preview.reasoning('late');
  await sleep(30);
  assert.equal(edits.length, 2);
});

test('Discord turns Markdown tables into bullets and preserves ordinary code and pipes', () => {
  const code = '```js\nconst flags = READ | WRITE;\n```';
  const original = [
    'Options', '', '| Name | Details |', '| :--- | ---: |',
    '| Alpha | A \\| B |', '| Beta | [Link](https://example.org) |', '',
    'Price | Rating', '--- | ---', '10 | Good', '',
    '```markdown', '| Status |', '| --- |', '| Ready |', '```', '', code, 'X | Y',
  ].join('\n');
  assert.equal(formatDiscordText(original), [
    'Options', '', '- Name — Alpha · Details — A \\| B',
    '- Name — Beta · Details — [Link](https://example.org)', '',
    '- Price — 10 · Rating — Good', '', '- Status — Ready', '', code, 'X | Y',
  ].join('\n'));
  assert.equal(formatDiscordText('```md\n| Name |\n| --- |\n| Alpha |\n'), '- Name — Alpha');
});

test('oversized fenced code stays fenced and fits Discord messages', () => {
  const chunks = splitMessage('Intro\n```js\n' + 'const text = "🙂";\n'.repeat(400) + '```\nEnd');
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 2000);
    assert.equal((chunk.match(/```/g) ?? []).length % 2, 0);
  }
  assert.match(chunks.at(-1), /End$/);
  const emoji = '<a:wave:123456789012345678>';
  assert.ok(splitMessage('x'.repeat(1890) + emoji + ' 👍').some(chunk => chunk.includes(emoji)));
});

test('SQLite keeps all channel history across restarts and deduplicates turns', async t => {
  const path = await mkdtemp(join(tmpdir(), 'nim-discord-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const db = join(path, 'context.sqlite');
  let history = await openHistory(db);
  history.save('guild:channel', '1', 'old', 'old reply', []);
  const trace = { text: 'Consider the context.', truncated: true, url: 'https://discord.com/channels/guild/channel/reply' };
  history.saveReply('guild:channel', '2', { input: 'new', answer: 'new reply', stored: [] }, trace);
  history.saveReply('guild:channel', '2', { input: 'duplicate', answer: 'duplicate reply', stored: [] },
    { ...trace, text: 'Duplicate trace.' });
  history.save('guild:thread', '3', 'thread', 'thread reply', []);
  history.close();
  const legacy = new DatabaseSync(db);
  legacy.exec('UPDATE turns SET tokens = 750000');
  legacy.close();
  history = await openHistory(db);
  const messages = [...history.snapshot('guild:channel').messages()];
  assert.deepEqual(messages.map(message => message.content), ['old', 'old reply', 'new', 'new reply']);
  assert.deepEqual({ ...history.getReasoning('guild:channel') }, { ...trace, truncated: 1 });
  assert.equal(history.getReasoning('guild:thread'), undefined);
  history.reset('guild:channel');
  assert.equal(history.getReasoning('guild:channel'), undefined);
  assert.equal(history.has('guild:channel', '2'), false);
  assert.equal(history.has('guild:thread', '3'), true);
  history.close();
});

test('the assistant extracts a link and includes the full chat history without a shortened retry', async t => {
  const history = await openHistory(':memory:');
  t.after(() => history.close());
  history.save('channel', 'first', 'first question', 'first reply', []);
  history.save('channel', 'prior', 'previous question', 'previous reply', []);
  const requests = [];
  const contextError = new ProviderError('NVIDIA', 400, 'maximum context length');
  const answerTurn = createAssistant({ config, history, validateUrl: async value => value,
    providers: {
      extract: async urls => ({ results: [{ url: urls[0], raw_content: 'The item is blue.' }] }),
      async generate(settings) {
        requests.push(settings.messages);
        if (requests.length === 1) return { content: '', toolCalls: [{
          id: 'read', function: { name: 'read_links', arguments: '{"urls":["https://example.org/test"]}' },
        }] };
        if (requests.length > 2) throw contextError;
        return { content: 'The item is blue [1].', toolCalls: [] };
      },
    },
  });
  const turn = {
    request: { channel: 'channel', text: 'What color? https://example.org/test', files: [] },
    signal: signal(), status() {}, reasoning() {},
  };
  const reply = await answerTurn(turn);
  assert.equal(reply.sources[0].url, 'https://example.org/test');
  assert.match(reply.input, /The item is blue/);
  assert.deepEqual(requests[0].slice(1, -1).map(message => message.content),
    ['first question', 'first reply', 'previous question', 'previous reply']);
  await assert.rejects(answerTurn(turn), error => error === contextError);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2], requests[0]);
});

test('an image request returns a public image alongside the caption', async t => {
  const history = await openHistory(':memory:');
  t.after(() => history.close());
  const url = 'https://example.org/cat.jpg';
  const answerTurn = createAssistant({ config, history, validateUrl: async candidate => candidate, providers: {
    async searchImages(query) {
      assert.equal(query, 'orange cat');
      return ['file:///private', url];
    },
    async generate({ messages }) {
      if (messages.at(-1).role === 'tool') return { content: 'Mèo cam đây!', toolCalls: [] };
      return { content: '', toolCalls: [{ id: 'cat', type: 'function',
        function: { name: 'send_image', arguments: JSON.stringify({ query: 'orange cat' }) } }] };
    },
  } });
  const result = await answerTurn({ request: { channel: 'channel', text: 'Gửi ảnh mèo cam', files: [] },
    signal: signal(), status() {} });
  assert.equal(result.imageUrl, url);
  assert.equal(result.answer, 'Mèo cam đây!');
});

test('a standalone upload uses the new image without revisiting the previous web question', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from(png, 'base64')));
  const history = await openHistory(':memory:');
  t.after(() => history.close());
  const source = { url: 'https://example.com/weather', title: 'Weather', text: 'Previous web result' };
  history.save('channel', 'old', 'Will it rain?', 'See the weather sources', [source]);
  const file = { name: 'sign.png', url: 'https://cdn.discordapp.com/attachments/1/2/sign.png', size: 100 };
  const calls = [];
  const answerTurn = createAssistant({ config, history, providers: {
    async generate({ model, messages, tools }) {
      calls.push(model);
      if (model === config.models.vision) {
        assert.equal(messages[1].content[1].image_url.url, `data:image/png;base64,${png}`);
        return { content: 'Biển báo ghi EXIT.', toolCalls: [] };
      }
      assert.deepEqual(tools, []);
      assert.deepEqual(messages.map(message => message.role), ['system', 'user']);
      const input = JSON.parse(messages[1].content);
      assert.equal(input.question, 'Describe the newly attached images.');
      assert.deepEqual(input.imageObservations, [{ name: 'sign.png', text: 'Biển báo ghi EXIT.' }]);
      assert.equal(input.sources, undefined);
      return { content: 'Ảnh chụp biển báo EXIT.', toolCalls: [] };
    },
  } });
  const turn = { request: { channel: 'channel', text: '', files: [file] }, signal: signal(), status() {} };
  const reply = await answerTurn(turn);
  assert.deepEqual(calls, [config.models.vision, config.models.chat]);
  assert.equal(reply.answer, 'Ảnh chụp biển báo EXIT.');
  assert.deepEqual(reply.sources, []);
  assert.match(reply.input, /EXIT/);
  const unreadable = await answerTurn({
    ...turn, request: { ...turn.request, files: [{ ...file, size: config.limits.attachmentBytes + 1 }] },
  });
  assert.match(unreadable.answer, /chưa đọc được ảnh/);
  assert.deepEqual(calls, [config.models.vision, config.models.chat]);
});

test('captioned images are inspected before chat can search, read, and stream the answer', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from(png, 'base64')));
  const history = await openHistory(':memory:');
  t.after(() => history.close());
  let calls = 0;
  let searches = 0;
  let reads = 0;
  let vision = 0;
  const streamed = [];
  const url = 'https://example.org/release';
  const file = { name: 'sign.png', url: 'https://cdn.discordapp.com/attachments/1/2/sign.png', size: 100 };
  const toolCall = (id, name, args) => ({
    id, type: 'function', function: { name, arguments: JSON.stringify(args) },
  });
  const answerTurn = createAssistant({ config, history, validateUrl: async candidate => candidate, providers: {
    async search(query) {
      searches++;
      assert.equal(query, 'current release');
      history.save('channel', 'parallel-request', 'A separate question.', 'A separate answer.', []);
      return [{ url, content: 'Version 2 is released.' }];
    },
    async extract(urls) {
      reads++;
      assert.deepEqual(urls, [url]);
      return { results: [{ url, raw_content: 'Release notes: Version 2 is generally available.' }] };
    },
    async generate({ model, tools, messages, onAnswer }) {
      if (model === config.models.vision) {
        vision++;
        assert.equal(calls, 0);
        assert.match(messages[1].content[0].text, /What does the sign say/);
        assert.equal(messages[1].content[1].image_url.url, `data:image/png;base64,${png}`);
        return { content: 'The attached sign says EXIT.', toolCalls: [] };
      }
      if (++calls === 1) {
        assert.deepEqual(tools.map(tool => tool.function.name), ['search_web', 'read_links', 'send_image']);
        assert.match(messages[1].content, /The attached sign says EXIT/);
        return { content: '', toolCalls: [toolCall('search', 'search_web', { query: 'current release' })] };
      }
      assert.equal(messages[3].role, 'tool');
      assert.ok(messages.every(message => !message.content?.includes('A separate answer.')));
      assert.equal(messages[3].tool_call_id, 'search');
      assert.match(messages[3].content, /Version 2 is released/);
      if (calls === 2) {
        return { content: '', toolCalls: [
          toolCall('read', 'read_links', { urls: [url, 'https://not-offered.example.org/'] }),
          toolCall('duplicate', 'search_web', { query: 'a repeat' }),
        ] };
      }
      assert.deepEqual(messages.slice(-2).map(message => message.tool_call_id), ['read', 'duplicate']);
      assert.match(messages.at(-2).content, /generally available/);
      assert.match(messages.at(-1).content, /already attempted/);
      onAnswer('Version 2');
      onAnswer(' is available [1].');
      return { content: 'Version 2 is available [1].', toolCalls: [] };
    },
  } });
  const reply = await answerTurn({
    request: { channel: 'channel', text: 'What just shipped? What does the sign say?', files: [file] },
    status() {}, reasoning() {}, signal: signal(), answerDelta: delta => streamed.push(delta),
  });
  assert.equal(searches, 1);
  assert.equal(reads, 1);
  assert.equal(vision, 1);
  assert.equal(reply.answer, 'Version 2 is available [1].');
  assert.equal(reply.sources.length, 1);
  assert.deepEqual(streamed, ['Version 2', ' is available [1].']);
  assert.match(reply.input, /EXIT/);
  assert.doesNotMatch(reply.input, /tool_calls|cdn\.discordapp\.com/);
});

test('public URL checks reject internal and private destinations', async () => {
  const resolve = async () => [{ address: '127.0.0.1' }];
  assert.equal(await publicUrl('file:///example', signal(), resolve), null);
  assert.equal(await publicUrl('http://127.0.0.1/', signal(), resolve), null);
  assert.equal(await publicUrl('https://example.org', signal(), resolve), null);
  assert.equal(await publicUrl('https://example.org/a#anchor', signal(),
    async () => [{ address: '93.184.216.34' }]), 'https://example.org/a');
});

test('the local document worker extracts text from DOCX', async () => {
  const JSZip = createRequire(import.meta.resolve('mammoth'))('jszip');
  const docx = new JSZip();
  docx.file('word/document.xml',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Readable DOCX</w:t></w:r></w:p></w:body></w:document>');
  const word = await extractDocx(await docx.generateAsync({ type: 'uint8array' }), signal());
  assert.match(word.text ?? word.error, /Readable DOCX/);
});

test('PDF attachments are rejected before download', async () => {
  const result = await readAttachments({
    files: [{ name: 'example.pdf', size: 1000 }], config, signal: signal(),
  });
  assert.deepEqual(result, {
    notes: ['example.pdf: unsupported type or attachment exceeds the size limit.'], evidence: [],
  });
});

test('image attachments download from Discord and send only the encoded image to vision', async t => {
  const url = 'https://cdn.discordapp.com/attachments/123/456/sign.png?ex=example';
  const fetcher = t.mock.method(globalThis, 'fetch', async value => new Response(value === url
    ? Buffer.from(png, 'base64') : 'Not an image'));
  let visionCalls = 0;
  const result = await readAttachments({
    files: [
      { name: 'sign.png', url, size: 1000 },
      { name: 'private.png', url: 'https://example.org/attachments/secret.png', size: 1000 },
      { name: 'invalid.png', url: 'https://cdn.discordapp.com/attachments/123/456/invalid.png', size: 1000 },
    ],
    question: 'What does the sign say?', config, signal: signal(), status() {}, reasoning() {},
    providers: { async generate({ model, messages }) {
      visionCalls++;
      assert.equal(model, config.models.vision);
      assert.equal(messages[1].content[1].image_url.url, `data:image/png;base64,${png}`);
      return { content: 'The sign says EXIT.', toolCalls: [] };
    } },
  });
  assert.deepEqual(result.evidence, [{ name: 'sign.png', text: 'The sign says EXIT.' }]);
  assert.equal(fetcher.mock.callCount(), 2);
  assert.equal(fetcher.mock.calls[0].arguments[0], url);
  assert.equal(fetcher.mock.calls[0].arguments[1].redirect, 'error');
  assert.equal(visionCalls, 1);
  assert.match(result.notes[0], /private\.png: Could not read/);
  assert.match(result.notes[1], /invalid\.png: Could not read/);
});

test('vision retries a gateway failure once and recovers or reports the NVIDIA outage', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from(png, 'base64')));
  const files = [{ name: 'sign.png', url: 'https://cdn.discordapp.com/attachments/123/456/sign.png', size: 1000 }];
  const inspect = async (recovers) => {
    let attempts = 0;
    const result = await readAttachments({
      files, question: '', config, signal: signal(), status() {},
      providers: { async generate() {
        if (++attempts === 2 && recovers) return { content: 'The sign says EXIT.' };
        throw Object.assign(new Error('NVIDIA request failed.'), { status: 503 });
      } },
    });
    assert.equal(attempts, 2);
    return result;
  };
  const [recovered, unavailable] = await Promise.all([inspect(true), inspect(false)]);
  assert.deepEqual(recovered, { notes: [], evidence: [{ name: 'sign.png', text: 'The sign says EXIT.' }] });
  assert.deepEqual(unavailable.evidence, []);
  assert.match(unavailable.notes[0], /sign\.png.*NVIDIA.*HTTP 503/);
});

test('Discord streams reasoning and the answer before completion in the same reply', { timeout: 12000 }, async t => {
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  const history = await openHistory(':memory:');
  t.after(() => history.close());
  const stages = new EventEmitter();
  const finished = once(stages, 'finished');
  const shown = once(stages, 'preview');
  const shownPartial = once(stages, 'partial');
  const updates = [];
  const answerTable = '| Item | Result |\n| --- | --- |\n| First | Ready |';
  const nextRow = '\n| Second | Done |';
  const firstBullet = '- Item — First · Result — Ready';
  const finalBullets = `${firstBullet}\n- Item — Second · Result — Done`;
  attachBot({
    client, history, config: { ...config, discord: { guildId: 'guild', autoReplyChannelIds: [] } },
    async answerTurn({ request, reasoning, answerDelta }) {
      assert.deepEqual(request.discordEmojis, ['<a:wave:123456789012345678>']);
      reasoning('Compare the evidence.');
      await shown;
      reasoning('\n' + 'More evidence.\n'.repeat(160) + 'End of reasoning.');
      answerDelta(answerTable);
      await shownPartial;
      answerDelta(nextRow);
      const sources = [{ title: 'Example', url: 'https://example.org/test', text: 'Evidence.' }];
      return { answer: answerTable + nextRow, sources, warnings: [], input: 'prompt', stored: sources };
    },
  });
  client.emit('messageCreate', {
    id: 'reply', guildId: 'guild', channelId: 'channel', content: '<@bot> Hello',
    channel: { type: ChannelType.GuildText },
    guild: { members: { me: null }, emojis: { cache: new Collection([
      ['1', { available: true, name: 'wave', roles: { cache: new Collection() },
        toString: () => '<a:wave:123456789012345678>' }],
      ['2', { available: false, name: 'hidden' }],
    ]) } },
    author: { id: 'owner', username: 'Test' }, mentions: { users: new Set(['bot']) }, attachments: new Map(),
    reply: async original => {
      updates.push(original);
      return { edit: async update => {
        updates.push(update);
        if (update.content.includes('Compare the evidence.')) stages.emit('preview');
        if (update.content === firstBullet) stages.emit('partial');
        if (update.content === finalBullets) stages.emit('finished');
        return { url: 'https://discord.com/channels/guild/channel/answer' };
      } };
    },
  });
  await finished;
  assert.equal(updates.length, 4);
  assert.match(updates[0].content, /Thinking/);
  assert.equal(updates[1].content, '**Thinking…**\nCompare the evidence.');
  assert.equal(updates[2].content, firstBullet);
  assert.equal(updates[3].content, finalBullets);
  assert.deepEqual(updates[3].components, []);
  assert.deepEqual(updates[3].allowedMentions.parse, []);
  await sleep(0);
  assert.equal(history.has('guild:channel', 'reply'), true);
  async function showReasoning(channelId) {
    const parts = [];
    const response = once(stages, 'reasoningCommand');
    client.emit('interactionCreate', {
      guildId: 'guild', channelId, channel: { type: ChannelType.GuildText },
      isChatInputCommand: () => true, commandName: 'reasoning',
      reply: async message => {
        parts.push(message);
        stages.emit('reasoningCommand');
      },
      followUp: async message => parts.push(message),
    });
    await response;
    await sleep(0);
    return parts;
  }
  const parts = await showReasoning('channel');
  const [result] = parts;
  assert.match(result.content, /Compare the evidence/);
  assert.match(result.content, /discord\.com\/channels\/guild\/channel\/answer/);
  assert.equal(parts.length, 2);
  assert.match(parts.at(-1).content, /End of reasoning\.$/);
  for (const part of parts) {
    assert.ok(part.flags & MessageFlags.Ephemeral);
    assert.ok(part.content.length <= 2000);
    assert.equal(part.files, undefined);
  }
  assert.match((await showReasoning('other-channel'))[0].content, /No reasoning is available/);
});

test('two Discord requests run in one channel and Stop cancels only its matching reply', { timeout: 8000 }, async t => {
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  const channel = { type: ChannelType.GuildText };
  const events = new EventEmitter();
  const history = await openHistory(':memory:');
  t.after(() => history.close());
  const secondCanFinish = once(events, 'releaseSecond');
  attachBot({ client, history, config: { ...config, discord: { guildId: 'guild', autoReplyChannelIds: ['channel'] } },
    async answerTurn({ signal: abort, request }) {
      events.emit('running', request.text);
      if (request.text === 'Second question') {
        await secondCanFinish;
        assert.equal(abort.aborted, false);
        return { answer: 'Second answer.', sources: [], warnings: [], input: 'Second prompt.', stored: [] };
      }
      await sleep(5000, null, { signal: abort });
      assert.fail('The request should be stopped before completion.');
    },
  });
  const stopped = once(events, 'stopped');
  const finished = once(events, 'finished');
  const message = (id, owner, content) => ({
    id, guildId: 'guild', channelId: 'channel', channel, content,
    author: { id: owner, username: 'Test' }, mentions: { users: new Set() }, attachments: new Map(),
    reply: async first => {
      if (id === 'third') return events.emit('busy', first);
      assert.match(first.content, /Thinking/);
      return { edit: async update => {
        if (id === 'request' && update.content === 'Stopped.') events.emit('stopped', update);
        if (id === 'second' && update.content === 'Second answer.') events.emit('finished');
      } };
    },
  });
  const firstRunning = once(events, 'running');
  client.emit('messageCreate', message('request', 'owner', 'First question'));
  assert.deepEqual(await firstRunning, ['First question']);
  const secondRunning = once(events, 'running');
  client.emit('messageCreate', message('second', 'another-user', 'Second question'));
  assert.deepEqual(await secondRunning, ['Second question']);
  const busy = once(events, 'busy');
  client.emit('messageCreate', message('third', 'third-user', 'Third question'));
  assert.match((await busy)[0].content, /busy/);
  const clicked = user => ({
    channelId: 'channel', guildId: 'guild', channel, user: { id: user }, customId: 'stop:request',
    isChatInputCommand: () => false, isMessageContextMenuCommand: () => false, isButton: () => true,
    reply: async response => events.emit('denied', response), deferUpdate: async () => {},
  });
  const denied = once(events, 'denied');
  client.emit('interactionCreate', clicked('another-user'));
  assert.match((await denied)[0].content, /Only the requester/);
  client.emit('interactionCreate', clicked('owner'));
  assert.deepEqual((await stopped)[0].components, []);
  assert.equal(history.has('guild:channel', 'request'), false);
  const expired = once(events, 'denied');
  client.emit('interactionCreate', clicked('owner'));
  assert.match((await expired)[0].content, /already finished/);
  events.emit('releaseSecond');
  await finished;
  await sleep(0);
  assert.equal(history.has('guild:channel', 'second'), true);
});

test('Discord requests pass both the display name and username to the assistant', { timeout: 6000 }, async t => {
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  const history = await openHistory(':memory:');
  t.after(() => history.close());
  const finished = once(client, 'finished');
  let seenAuthor;
  attachBot({
    client, history, config: { ...config, discord: { guildId: 'guild', autoReplyChannelIds: [] } },
    async answerTurn({ request }) {
      seenAuthor = request.author;
      return { answer: 'Done.', sources: [], warnings: [], input: 'prompt', stored: [] };
    },
  });
  client.emit('messageCreate', {
    id: 'reply', guildId: 'guild', channelId: 'channel', content: '<@bot> Hello',
    channel: { type: ChannelType.GuildText },
    guild: { members: { me: null }, emojis: { cache: new Collection() } },
    member: { displayName: 'Vũ Thế Long' },
    author: { id: 'long', username: 'hello190819' }, mentions: { users: new Set(['bot']) },
    attachments: new Map(),
    reply: async () => ({
      edit: async update => {
        if (update.content === 'Done.') client.emit('finished');
        return { url: 'https://discord.com/channels/guild/channel/answer' };
      },
    }),
  });
  await finished;
  assert.equal(seenAuthor, 'Vũ Thế Long (@hello190819)');
});
