import {
  ApplicationCommandType, ContextMenuCommandBuilder, PermissionFlagsBits, SlashCommandBuilder,
} from 'discord.js';

const command = (name, description) => new SlashCommandBuilder().setName(name).setDescription(description);

export const commands = [
  command('status', 'Privately view bot status and this conversation’s context usage'),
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
