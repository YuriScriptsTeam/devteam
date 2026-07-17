const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits, MessageFlags } = require('discord.js');

const database = require('../../../handlers/databaseManager');
const config = require('../../../config');
const embeds = require('../../../utils/embeds');
const logger = require('../../../utils/logger');
const { isModerator } = require('../../../utils/permissions');
const { slugify } = require('../../../utils/helpers');

/** Botões dentro do canal do ticket já aberto: reivindicar e fechar. */
function buildTicketRow({ claimed }) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('ticket_claim')
      .setLabel(claimed ? 'Reivindicado' : 'Reivindicar')
      .setEmoji('🙋')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(claimed),
    new ButtonBuilder().setCustomId('ticket_close').setLabel('Fechar Ticket').setEmoji('🔒').setStyle(ButtonStyle.Danger)
  );
}

function buildConfirmCloseRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ticket_close_confirm').setLabel('Confirmar').setEmoji('✅').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('ticket_close_cancel').setLabel('Cancelar').setEmoji('↩️').setStyle(ButtonStyle.Secondary)
  );
}

/**
 * Incrementa e persiste o contador de um tipo de ticket específico, e retorna
 * o número já usado por ESTE ticket (contador pós-incremento).
 */
function nextTicketNumber(guildId, typeId) {
  const guildConfig = database.getGuild(guildId);
  const type = guildConfig.ticketTypes.find((t) => t.id === typeId);
  type.counter = (type.counter || 0) + 1;
  database.updateGuild(guildId, { ticketTypes: guildConfig.ticketTypes });
  return type.counter;
}

async function openTicket(client, interaction) {
  const { guild, user } = interaction;
  const [, typeId] = interaction.customId.split(':');

  const guildConfig = database.getGuild(guild.id);
  const type = guildConfig.ticketTypes.find((t) => t.id === typeId);

  if (!type) {
    return interaction.reply({
      embeds: [embeds.error('Este tipo de ticket não existe mais. Peça a um administrador para republicar o painel com `/ticket-criar`.')],
      flags: MessageFlags.Ephemeral
    });
  }

  const existing = database.findOpenTicket(guild.id, user.id);
  if (existing) {
    return interaction.reply({
      embeds: [embeds.error(`Você já tem um ticket aberto: <#${existing.channelId}>`)],
      flags: MessageFlags.Ephemeral
    });
  }

  const category = guild.channels.cache.get(type.categoryId);
  if (!category) {
    return interaction.reply({
      embeds: [embeds.error('A categoria configurada para este tipo de ticket não existe mais. Peça a um administrador para reconfigurar.')],
      flags: MessageFlags.Ephemeral
    });
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const number = nextTicketNumber(guild.id, type.id);
  const channelName = `${slugify(type.label)}-${String(number).padStart(4, '0')}`;

  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    {
      id: user.id,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory]
    },
    {
      id: client.user.id,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels]
    }
  ];

  if (type.supportRoleId) {
    overwrites.push({
      id: type.supportRoleId,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory]
    });
  }

  let channel;
  try {
    channel = await guild.channels.create({
      name: channelName,
      type: ChannelType.GuildText,
      parent: category.id,
      permissionOverwrites: overwrites
    });
  } catch (err) {
    logger.error(`Falha ao criar canal de ticket: ${err.message}`);
    return interaction.editReply({
      embeds: [embeds.error('Não foi possível criar o canal do ticket. Verifique minhas permissões na categoria configurada.')]
    });
  }

  database.createTicket(channel.id, { guildId: guild.id, userId: user.id, typeId: type.id, typeLabel: type.label, number });

  const welcomeText = (guildConfig.ticketWelcomeMessage || config.defaultGuildConfig.ticketWelcomeMessage)
    .replaceAll('{usuario}', `${user}`)
    .replaceAll('{tipo}', type.label);

  const welcomeEmbed = new EmbedBuilder()
    .setColor(config.colors.default)
    .setTitle(`${type.emoji || '🎫'} ${channelName}`)
    .setDescription(welcomeText);

  await channel.send({
    content: type.supportRoleId ? `<@&${type.supportRoleId}>` : undefined,
    embeds: [welcomeEmbed],
    components: [buildTicketRow({ claimed: false })]
  });

  logger.info(`Ticket "${channelName}" aberto por ${user.tag} em ${guild.name}.`);

  return interaction.editReply({ embeds: [embeds.success(`Seu ticket foi criado: ${channel}`)] });
}

async function claimTicket(interaction) {
  if (!isModerator(interaction.member)) {
    return interaction.reply({ embeds: [embeds.error('Apenas a equipe de suporte pode reivindicar tickets.')], flags: MessageFlags.Ephemeral });
  }

  const ticket = database.getTicket(interaction.channel.id);
  if (!ticket) {
    return interaction.reply({ embeds: [embeds.error('Este canal não é um ticket ativo.')], flags: MessageFlags.Ephemeral });
  }

  if (ticket.claimedBy) {
    return interaction.reply({ embeds: [embeds.error(`Este ticket já foi reivindicado por <@${ticket.claimedBy}>.`)], flags: MessageFlags.Ephemeral });
  }

  database.updateTicket(interaction.channel.id, { claimedBy: interaction.user.id });

  await interaction.update({ components: [buildTicketRow({ claimed: true })] });
  return interaction.followUp({ embeds: [embeds.success(`Ticket reivindicado por ${interaction.user}.`)] });
}

async function promptClose(interaction) {
  if (!isModerator(interaction.member)) {
    return interaction.reply({ embeds: [embeds.error('Apenas a equipe de suporte pode fechar tickets.')], flags: MessageFlags.Ephemeral });
  }

  const ticket = database.getTicket(interaction.channel.id);
  if (!ticket) {
    return interaction.reply({ embeds: [embeds.error('Este canal não é um ticket ativo.')], flags: MessageFlags.Ephemeral });
  }

  return interaction.reply({
    embeds: [embeds.warning('Tem certeza que deseja fechar este ticket? O canal será excluído em seguida.')],
    components: [buildConfirmCloseRow()],
    flags: MessageFlags.Ephemeral
  });
}

async function confirmClose(client, interaction) {
  const ticket = database.getTicket(interaction.channel.id);
  if (!ticket) {
    return interaction.update({ embeds: [embeds.error('Este ticket já não existe mais.')], components: [] });
  }

  database.updateTicket(interaction.channel.id, { status: 'closed', closedBy: interaction.user.id, closedAt: Date.now() });

  await interaction.update({ embeds: [embeds.success('Ticket será fechado em alguns segundos...')], components: [] });
  logger.info(`Ticket "${interaction.channel.name}" fechado por ${interaction.user.tag}.`);

  setTimeout(() => {
    interaction.channel.delete().catch((err) => logger.error(`Falha ao excluir canal de ticket: ${err.message}`));
  }, 5000);
}

async function cancelClose(interaction) {
  return interaction.update({ embeds: [embeds.info('Fechamento cancelado.')], components: [] });
}

/** Ponto de entrada único para qualquer botão cujo customId comece com "ticket_" (mas não "ticketbuilder_"). */
async function handleTicketButton(client, interaction) {
  const [action] = interaction.customId.split(':');

  switch (action) {
    case 'ticket_open':
      return openTicket(client, interaction);
    case 'ticket_claim':
      return claimTicket(interaction);
    case 'ticket_close':
      return promptClose(interaction);
    case 'ticket_close_confirm':
      return confirmClose(client, interaction);
    case 'ticket_close_cancel':
      return cancelClose(interaction);
    default:
      return;
  }
}

module.exports = { handleTicketButton };
