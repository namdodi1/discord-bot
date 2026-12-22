import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, LabelBuilder, MessageFlags, ModalBuilder,
  PermissionFlagsBits, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { findUrls } from './assistant.js';
import { readTextAttachment } from './attachments.js';
import { errorDetails, writeLog } from './logging.js';
import { formatDiscordText, previewEdits, splitMessage } from './presentation.js';

const noMentions = { parse: [], repliedUser: false };
const sessionMs = 15 * 60 * 1000;
const modalPromptLength = 4000;
const maxPromptBytes = 64 * 1024;
const reasoningLimit = 48000;
const messageLink = /^https?:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)\/?(?:[?#].*)?$/i;
const textChannels = new Set([
  ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.PublicThread,
  ChannelType.PrivateThread, ChannelType.AnnouncementThread,
]);

function payload(content, components = []) {
  return { content, components, allowedMentions: noMentions };
}

function guildEmojiTags(guild) {
  if (!guild) return [];
  const member = guild.members.me;
  return guild.emojis.cache
    .filter(emoji => emoji.available && emoji.name &&
      (!emoji.roles.cache.size || emoji.roles.cache.some(role => member?.roles.cache.has(role.id))))
    .map(emoji => emoji.toString());
}

function privateReply(interaction, content, components = []) {
  return interaction.reply({ ...payload(content, components), flags: MessageFlags.Ephemeral });
}

function button(id, label, style = ButtonStyle.Secondary) {
  return new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
}

function row(...parts) {
  return new ActionRowBuilder().addComponents(parts);
}

function questionModal(id, title) {
  return new ModalBuilder().setCustomId(id).setTitle(title).addComponents(row(
    new TextInputBuilder().setCustomId('question').setLabel('Your question')
      .setStyle(TextInputStyle.Paragraph).setMaxLength(4000).setRequired(true),
  ));
}

function promptModal(id, value) {
  return new ModalBuilder().setCustomId(`prompt-modal:${id}`).setTitle('Edit Channel Prompt')
    .addLabelComponents(new LabelBuilder().setLabel('System prompt').setTextInputComponent(
      new TextInputBuilder().setCustomId('prompt').setStyle(TextInputStyle.Paragraph)
        .setMaxLength(modalPromptLength).setRequired(true).setValue(value),
    ));
}

function textResult({ answer, warnings }) {
  return [answer,
    warnings.length && `**Unavailable or limited inputs**\n${warnings.map(note => '- ' + note).join('\n')}`,
  ].filter(Boolean).join('\n\n');
}

async function discordInput(text, origin, target, referencedId, botId, signal) {
  const seen = new Set();
  const files = new Map();
  const quoted = [];
  const warnings = [];
  const { guildId, channelId, channel } = origin;
  function append(message) {
    if (!message || (message.channelId && message.channelId !== channelId) || seen.has(message.id)) return;
    if (message.id) seen.add(message.id);
    const content = message.content?.trim();
    if (content) {
      const quotedAuthor = message.author?.username
        ? (message.author.displayName && message.author.displayName !== message.author.username
          ? `${message.author.displayName} (@${message.author.username})` : message.author.username)
        : (message.author?.displayName ?? 'Quoted message');
      quoted.push(`${quotedAuthor}: ${content.slice(0, 4000)}`);
    }
    for (const attachment of message.attachments?.values() ?? []) files.set(attachment.id, attachment);
    for (const snapshot of message.messageSnapshots?.values() ?? []) {
      if (snapshot.content?.trim()) quoted.push(`Forwarded message: ${snapshot.content.slice(0, 4000)}`);
      for (const attachment of snapshot.attachments?.values() ?? []) files.set(attachment.id, attachment);
    }
  }
  if (origin.attachments) {
    for (const attachment of origin.attachments.values()) files.set(attachment.id, attachment);
    append({ messageSnapshots: origin.messageSnapshots });
  }
  append(target);

  const messageIds = new Set();
  if (referencedId && (!origin.reference?.channelId || origin.reference.channelId === channelId)) {
    messageIds.add(referencedId);
  }
  for (const url of findUrls(text)) {
    const match = messageLink.exec(url);
    if (!match) continue;
    if (match[1] !== guildId || match[2] !== channelId) {
      warnings.push('Forward the message here to include content from another channel.');
      continue;
    }
    messageIds.add(match[3]);
  }
  for (const id of [...messageIds].slice(0, 3)) {
    signal.throwIfAborted();
    if (seen.has(id)) continue;
    try {
      const message = await channel.messages.fetch({ message: id, force: true });
      if (message.author?.id !== botId) append(message);
      if (!message.content?.trim() && !message.attachments.size && !message.messageSnapshots?.size) {
        warnings.push('The referenced message has no readable content.');
      }
    } catch {
      warnings.push('A referenced Discord message was deleted or is unavailable.');
    }
  }
  return { files: [...files.values()], quoted: quoted.join('\n\n').slice(0, 16000), warnings };
}

async function openDelivery(origin, interaction, log) {
  const controls = [row(button(`stop:${origin.id}`, 'Stop', ButtonStyle.Danger))];
  const initial = payload('**Thinking…**', controls);
  let edit;
  let follow;
  if (interaction) {
    await origin.deferReply();
    edit = update => origin.editReply(update);
    follow = update => origin.followUp(update);
    await edit(initial).catch(error => log('discord.initial_edit_failed', errorDetails(error), 'warn'));
  } else {
    const message = await origin.reply(initial);
    edit = update => message.edit(update);
    follow = update => origin.channel.send(update);
  }

  const preview = previewEdits({ edit: content => edit(payload(content, controls)),
    onError: error => log('discord.preview_failed', errorDetails(error), 'warn') });
  let sent = 0;
  async function finishNotice(content) {
    await preview.close();
    await edit(payload(content));
  }
  return {
    preview,
    async fail(content) {
      if (!sent) await finishNotice(content);
    },
    async send(content, imageUrl) {
      const chunks = splitMessage(formatDiscordText(content));
      let first = payload(chunks[0]);
      if (imageUrl) first.embeds = [{ image: { url: imageUrl }, title: 'Mở ảnh', url: imageUrl }];
      let posted;
      try {
        posted = await edit(first);
      } catch (error) {
        if (!imageUrl) throw error;
        log('discord.image_embed_failed', errorDetails(error), 'warn');
        chunks.push(imageUrl);
        first = payload(chunks[0]);
        posted = await edit(first);
      }
      sent = 1;
      try {
        while (sent < chunks.length) {
          await follow(payload(chunks[sent]));
          sent++;
        }
      } catch (error) {
        log('discord.follow_up_failed', { sent, total: chunks.length, ...errorDetails(error) }, 'warn');
        const notice = `Chỉ gửi được ${sent}/${chunks.length} phần của câu trả lời.`;
        const marked = chunks[0] + '\n\n' + notice;
        const update = marked.length <= 2000 ? { ...first, content: marked }
          : { ...first, embeds: [...(first.embeds ?? []), { description: notice }] };
        await edit(update).catch(error => log('discord.partial_notice_failed', errorDetails(error), 'warn'));
      }
      return { sent, total: chunks.length, url: posted?.url };
    },
  };
}

function responseError(error, signal) {
  if (signal.aborted) return 'Stopped.';
  if (error.status === 429 || error.status === 432) return 'The AI service is rate limited. Try again later.';
  if (error.status === 401 || error.status === 403) return 'The AI service rejected its credentials. Ask an administrator to check setup.';
  if (error.contextLength) {
    return 'The full chat history and this request exceed the AI service’s context limit.';
  }
  return 'I could not complete this request. Please try again.';
}

export function attachBot({ client, config, answerTurn, history, getPrompt, logger = writeLog }) {
  const active = new Map();
  const sessions = new Map();
  const cooldowns = new Map();
  const autoChannels = new Set(config.discord.autoReplyChannelIds);
  const { limits } = config;
  const key = origin => `${origin.guildId}:${origin.channelId}`;
  const parentId = origin => origin.channel?.isThread?.() ? origin.channel.parentId : undefined;
  const activePrompt = origin => getPrompt(origin.channelId, parentId(origin));
  const canEditPrompt = origin => origin.memberPermissions?.has(PermissionFlagsBits.Administrator);
  const withOrigin = origin => (event, fields, level) => logger(event, {
    requestId: origin.id, guildId: origin.guildId, channelId: origin.channelId, ...fields,
  }, level);

  function saveSession(id, session) {
    const now = Date.now();
    for (const [entry, data] of sessions) if (data.until <= now) sessions.delete(entry);
    if (sessions.size >= 512) sessions.delete(sessions.keys().next().value);
    sessions.set(id, { ...session, until: now + sessionMs });
  }

  function getSession(id, channel, type) {
    const session = sessions.get(id);
    return session?.until > Date.now() && session.channel === channel && session.type === type ? session : undefined;
  }

  function permitted(origin) {
    return origin.guildId === config.discord.guildId && textChannels.has(origin.channel?.type);
  }

  async function runTurn(origin, text, { target, referencedId, interaction = false } = {}) {
    const channel = key(origin);
    if (active.has(origin.id) || history.has(channel, origin.id)) return;
    const user = interaction ? origin.user : origin.author;
    const now = Date.now();
    const log = withOrigin(origin);
    const blocked = active.size >= limits.concurrentTurns ? 'I’m busy right now. Please try again shortly.' :
      (cooldowns.get(user.id) > now ? 'Please wait a few seconds before starting another request.' : null);
    if (blocked) {
      log('turn.blocked', { activeTurns: active.size,
        reason: active.size >= limits.concurrentTurns ? 'capacity' : 'cooldown' });
      return interaction ? privateReply(origin, blocked) : origin.reply(payload(blocked));
    }
    const controller = new AbortController();
    const { signal } = controller;
    const task = { channel, owner: user.id, controller, finishing: false };
    active.set(origin.id, task);
    for (const [id, until] of cooldowns) if (until <= now) cooldowns.delete(id);
    cooldowns.set(user.id, now + limits.cooldownMs);
    let delivery;
    let reasoning = '';
    let reasoningTruncated = false;
    let nextReasoningStage = false;
    let stage = 'open_reply';
    try {
      log('turn.started', { source: interaction ? 'interaction' : 'message', activeTurns: active.size });
      delivery = await openDelivery(origin, interaction, log);
      const preview = delivery.preview;
      stage = 'resolve_input';
      const resolved = await discordInput(text, origin, target, referencedId, client.user.id, signal);
      signal.throwIfAborted();
      log('turn.input_resolved', { attachments: resolved.files.length, hasQuotedMessage: Boolean(resolved.quoted),
        warnings: resolved.warnings.length });
      stage = 'answer';
      const reply = await answerTurn({
        request: {
          text, ...resolved, channel, channelId: origin.channelId,
          parentChannelId: parentId(origin),
          author: origin.member?.displayName && origin.member.displayName !== user.username
            ? `${origin.member.displayName} (@${user.username})` : user.username,
          discordEmojis: guildEmojiTags(origin.guild),
        },
        signal,
        log,
        status(status) {
          nextReasoningStage = Boolean(reasoning);
          preview.status(status);
        },
        reasoning(delta) {
          if (nextReasoningStage) reasoning += '\n\n';
          nextReasoningStage = false;
          reasoning += delta;
          if (reasoning.length > reasoningLimit) {
            reasoning = reasoning.slice(-reasoningLimit).replace(/^[\uDC00-\uDFFF]/, '');
            reasoningTruncated = true;
          }
          preview.reasoning(delta);
        },
        answerDelta: preview.answer,
      });
      stage = 'deliver_reply';
      await preview.close();
      signal.throwIfAborted();
      task.finishing = true;
      const result = await delivery.send(textResult(reply), reply.imageUrl);
      if (result.sent !== result.total) {
        log('turn.partial', { sent: result.sent, total: result.total, elapsedMs: Date.now() - now }, 'warn');
        return;
      }
      stage = 'save_history';
      history.saveReply(channel, origin.id, reply, {
        text: reasoning.trim(), truncated: reasoningTruncated, url: result.url,
      });
      log('turn.completed', { elapsedMs: Date.now() - now, parts: result.sent,
        warnings: reply.warnings.length, hasImage: Boolean(reply.imageUrl) });
    } catch (error) {
      task.finishing = true;
      const elapsedMs = Date.now() - now;
      if (signal.aborted) log('turn.stopped', { stage, elapsedMs });
      else log('turn.failed', { stage, elapsedMs, ...errorDetails(error) }, 'error');
      await delivery?.fail(responseError(error, signal))
        .catch(noticeError => log('discord.error_notice_failed', errorDetails(noticeError), 'warn'));
    } finally {
      active.delete(origin.id);
    }
  }

  function showStatus(origin) {
    const channel = key(origin);
    let historyBytes = 0;
    let messageCount = 0;
    for (const { content } of history.snapshot(channel).messages()) {
      historyBytes += Buffer.byteLength(content);
      messageCount++;
    }
    const promptBytes = Buffer.byteLength(activePrompt(origin));
    const estimatedTokens = Math.ceil((promptBytes + historyBytes) / 4);
    const channelTurns = [...active.values()].filter(task => task.channel === channel).length;
    const gatewayPing = client.ws.ping;
    const since = client.readyTimestamp;
    return privateReply(origin, [
      '**Bot status**',
      `Discord Gateway: ${client.isReady() ? 'Online' : 'Reconnecting'} · ${gatewayPing >= 0 ? gatewayPing + ' ms' : 'latency unavailable'}`,
      since && `Connected since <t:${Math.floor(since / 1000)}:R>`,
      `Chat model: \`${config.models.chat}\``,
      `Active requests: ${channelTurns} here · ${active.size}/${limits.concurrentTurns} bot-wide`,
      `Saved turns here: ${messageCount / 2}`,
      `Context estimate: ~${estimatedTokens.toLocaleString('en-US')} tokens (system prompt + saved messages)`,
      `Output limit: ${limits.completionTokens.toLocaleString('en-US')} tokens per model call`,
    ].filter(Boolean).join('\n'));
  }

  async function showReasoning(origin) {
    const latest = history.getReasoning(key(origin));
    if (!latest) return privateReply(origin, 'No reasoning is available for the latest answer in this channel.');
    const heading = latest.url ? '**Reasoning for the [latest answer](' + latest.url + ')**' :
      '**Reasoning for the latest answer**';
    const header = latest.truncated ? heading + '\n_Only the most recent portion was retained._' : heading;
    const content = header + '\n\n' + formatDiscordText(latest.text);
    const options = { flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds };
    const [first, ...rest] = content.length <= 2000 ? [content] : splitMessage(content);
    await origin.reply({ ...payload(first), ...options });
    for (const chunk of rest) await origin.followUp({ ...payload(chunk), ...options });
  }

  function savePrompt(origin, previous, value) {
    const prompt = value.trim();
    if (!prompt) return 'The prompt is empty. Use /prompt reset to restore the configured prompt.';
    if (activePrompt(origin) !== previous) {
      return 'The prompt changed while you were editing. Open /prompt edit again.';
    }
    history.setPromptOverride(key(origin), prompt);
    return 'Channel prompt saved. It will be used for the next chat request.';
  }

  async function onPromptCommand(origin) {
    if (!canEditPrompt(origin)) return privateReply(origin, 'Only server administrators can manage prompts.');
    const subcommand = origin.options.getSubcommand();
    if (subcommand === 'reset') {
      const removed = history.clearPromptOverride(key(origin));
      return privateReply(origin, removed
        ? 'Discord override removed. The next request will use the configured or inherited prompt.'
        : 'This channel has no Discord prompt override.');
    }
    const current = activePrompt(origin);
    if (subcommand === 'view') {
      if (current.length <= 1850 && !current.includes('```')) {
        return privateReply(origin, '**Current system prompt**\n```text\n' + current + '\n```');
      }
      return origin.reply({
        ...payload('**Current system prompt**'), flags: MessageFlags.Ephemeral,
        files: [{ attachment: Buffer.from(current, 'utf8'), name: 'system-prompt.txt' }],
      });
    }
    if (subcommand !== 'edit') return;
    const file = origin.options.getAttachment('file');
    if (file) {
      await origin.deferReply({ flags: MessageFlags.Ephemeral });
      let text;
      try {
        text = await readTextAttachment(file, maxPromptBytes, AbortSignal.timeout(15000));
      } catch {
        return origin.editReply(payload('Could not read that file. Upload a UTF-8 .txt file up to 64 KiB.'));
      }
      return origin.editReply(payload(savePrompt(origin, current, text)));
    }
    if (current.length > modalPromptLength) {
      return privateReply(origin, 'This prompt is too long for a form. Use /prompt view to download it, then upload a replacement with /prompt edit file.');
    }
    saveSession(origin.id, { type: 'prompt-edit', channel: key(origin), user: origin.user.id, current });
    return origin.showModal(promptModal(origin.id, current));
  }

  async function onInteraction(origin) {
    if (!permitted(origin)) return;
    const channel = key(origin);
    if (origin.isChatInputCommand()) {
      switch (origin.commandName) {
        case 'status':
          return showStatus(origin);
        case 'ping':
          return privateReply(origin, `Online. Discord Gateway latency: ${Math.max(0, client.ws.ping)} ms.`);
        case 'help':
          return privateReply(origin, [
            '**AI assistant**', 'Mention me or just send a message in a configured AI channel.',
            'Ask for a web search or paste a link and tell me what to read.',
            'Right-click a message and choose Apps → Ask AI. Use Stop to cancel an active answer.',
            'Use /reasoning to privately view the latest answer’s reasoning in this channel.',
            'Use /status to privately check bot status and estimated context tokens.',
            'Ask me to send a picture of a subject to see an image from the web.',
            'Attach PNG, JPEG, TXT, Markdown, CSV, JSON, or DOCX.',
            'Send an image by itself for a description. Other requests use this channel or thread’s saved history.',
          ].join('\n'));
        case 'prompt':
          return onPromptCommand(origin);
        case 'reasoning':
          return showReasoning(origin);
        case 'reset':
          if (!origin.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
            return privateReply(origin, 'You need Manage Messages to clear this channel’s history.');
          }
          saveSession(origin.id, { type: 'reset', channel, user: origin.user.id });
          return privateReply(origin, 'Clear the shared AI history for this channel?',
            [row(button(`reset:${origin.id}`, 'Clear History', ButtonStyle.Danger))]);
        default:
          return;
      }
    }
    if (origin.isMessageContextMenuCommand() && origin.commandName === 'Ask AI') {
      saveSession(origin.id, { type: 'target', channel, target: origin.targetMessage, user: origin.user.id });
      return origin.showModal(questionModal(`ask-modal:${origin.id}`, 'Ask AI About This Message'));
    }
    if (!(origin.isButton() || origin.isModalSubmit())) return;
    const [kind, id] = origin.customId.split(':');
    if (kind === 'stop' && origin.isButton()) {
      const task = active.get(id);
      if (!task || task.channel !== channel || task.finishing || task.controller.signal.aborted) {
        return privateReply(origin, 'This request has already finished.');
      }
      if (task.owner !== origin.user.id) return privateReply(origin, 'Only the requester can stop this answer.');
      task.controller.abort();
      return origin.deferUpdate();
    }
    if (kind === 'reset' && origin.isButton()) {
      const session = getSession(id, channel, 'reset');
      if (session?.user !== origin.user.id || !origin.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
        return privateReply(origin, 'This confirmation has expired or you no longer have permission.');
      }
      if (active.values().some(task => task.channel === channel)) {
        return privateReply(origin, 'Please wait for this channel’s active answers before clearing history.');
      }
      history.reset(channel);
      for (const [entry, item] of sessions) if (item.channel === channel) sessions.delete(entry);
      return origin.update(payload('Channel history cleared.'));
    }
    if (kind === 'prompt-modal' && origin.isModalSubmit()) {
      if (!canEditPrompt(origin)) return privateReply(origin, 'Only server administrators can manage prompts.');
      const session = getSession(id, channel, 'prompt-edit');
      if (session?.user !== origin.user.id) return privateReply(origin, 'This form has expired. Please open it again.');
      sessions.delete(id);
      const prompt = origin.fields.getTextInputValue('prompt');
      if (prompt.length > modalPromptLength) return privateReply(origin, 'The prompt exceeds the form limit.');
      return privateReply(origin, savePrompt(origin, session.current, prompt));
    }
    if (kind === 'ask-modal' && origin.isModalSubmit()) {
      const session = getSession(id, channel, 'target');
      if (session?.user !== origin.user.id) return privateReply(origin, 'This form has expired. Please open it again.');
      sessions.delete(id);
      const text = origin.fields.getTextInputValue('question').trim();
      return runTurn(origin, text, { interaction: true, target: session.target });
    }
  }

  client.on('interactionCreate', origin => {
    void onInteraction(origin).catch(async error => {
      const log = withOrigin(origin);
      log('discord.interaction_failed', errorDetails(error), 'error');
      if (origin.deferred || origin.replied) return;
      await privateReply(origin, 'Something went wrong. Please try again.')
        .catch(noticeError => log('discord.error_notice_failed', errorDetails(noticeError), 'warn'));
    });
  });
  client.on('messageCreate', message => {
    if (!permitted(message) || message.author.bot || message.webhookId || message.system ||
        (!message.mentions.users.has(client.user.id) && !autoChannels.has(message.channelId))) return;
    const text = message.content.replace(new RegExp(`<@!?${client.user.id}>`, 'g'), '').trim();
    if (!text && !message.attachments.size && !message.reference?.messageId &&
        !message.messageSnapshots?.size && !message.mentions.users.has(client.user.id)) return;
    void runTurn(message, text, { referencedId: message.reference?.messageId })
      .catch(error => withOrigin(message)('discord.message_failed', errorDetails(error), 'error'));
  });
}
