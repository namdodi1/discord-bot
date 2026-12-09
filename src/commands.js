import {
  ApplicationCommandType, ContextMenuCommandBuilder, PermissionFlagsBits, SlashCommandBuilder,
} from 'discord.js';

const command = (name, description) => new SlashCommandBuilder().setName(name).setDescription(description);
const question = option => option.setName('question').setDescription('Your question for the AI').setMaxLength(4000);

export const commands = [
  command('ask', 'Ask the AI about anything or attach a file')
    .addStringOption(option => question(option).setRequired(true))
    .addAttachmentOption(option => option.setName('attachment').setDescription('An image or document to inspect')),
  command('read', 'Read and ask about a public URL or a Discord message')
    .addStringOption(option => option.setName('url').setDescription('The URL to read').setMaxLength(1500).setRequired(true))
    .addStringOption(question),
  command('search', 'Search the web and get an answer with sources')
    .addStringOption(option => option.setName('query').setDescription('The web search query').setMaxLength(400).setRequired(true)),
  command('reasoning', 'Privately view the reasoning for the latest answer in this channel'),
  command('reset', 'Clear the shared AI history for this channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  command('prompt', 'View or manage this channel’s system prompt')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand(option => option.setName('view').setDescription('View the system prompt in use for this channel'))
    .addSubcommand(option => option.setName('edit').setDescription('Edit the system prompt for this channel')
      .addAttachmentOption(file => file.setName('file').setDescription('A UTF-8 .txt prompt, up to 64 KiB')))
    .addSubcommand(option => option.setName('reset').setDescription('Remove this channel’s Discord prompt override')),
  command('help', 'Show how to use the AI bot'),
  command('ping', 'Check whether the bot is online'),
  new ContextMenuCommandBuilder().setName('Ask AI').setType(ApplicationCommandType.Message),
].map(definition => definition.toJSON());
