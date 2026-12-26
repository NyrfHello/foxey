import {
  ApplicationIntegrationType,
  InteractionContextType,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { getRandomPixivPost } from '../../../pixiv.js';
import { buildPixivMessage } from '../../../poster.js';
import { recordPostFetchFailure, recordPostSent } from '../../../stats.js';
import { logger } from '../../../utils/logger.js';

const PIXIV_BUTTON_ID = /^pixiv:([0-9]+):([\s\S]+)$/;

async function sendPixivResult(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
  query: string,
  avoidPostId?: string
): Promise<void> {
  await interaction.deferReply();

  let post;
  try {
    post = await getRandomPixivPost(query, avoidPostId);
  } catch (error) {
    logger.error('Could not fetch Pixiv posts', error);
    recordPostFetchFailure('Failed to fetch Pixiv post');
    await interaction.editReply(
      'Could not reach Pixiv right now. Try again in a moment.'
    );
    return;
  }

  if (!post) {
    await interaction.editReply(
      avoidPostId
        ? `Could not find another artwork on Pixiv for \`${query}\`.`
        : `Could not find an artwork on Pixiv for \`${query}\`.`
    );
    return;
  }

  await interaction.editReply(buildPixivMessage(post, query));
  recordPostSent();
}

/** Handles the Shuffle button on a Pixiv card. */
export async function handlePixivShuffleButton(
  interaction: ButtonInteraction
): Promise<void> {
  const match = PIXIV_BUTTON_ID.exec(interaction.customId);
  if (!match) {
    return;
  }

  const [, previousPostId, query] = match;
  await sendPixivResult(interaction, query, previousPostId);
}

/**
 * /p <query>
 * Sends a random Pixiv artwork matching a character or tag (all ratings,
 * including 18+ when PIXIV_PHPSESSID is configured).
 */
export const pCommand = {
  data: new SlashCommandBuilder()
    .setName('p')
    .setDescription('Send a random Pixiv illustration for a character or tag')
    .setIntegrationTypes(
      ApplicationIntegrationType.GuildInstall,
      ApplicationIntegrationType.UserInstall
    )
    .setContexts(
      InteractionContextType.Guild,
      InteractionContextType.BotDM,
      InteractionContextType.PrivateChannel
    )
    .addStringOption((option) =>
      option
        .setName('query')
        .setDescription('Character or tag, e.g. frieren or 初音ミク')
        .setRequired(true)
        .setMaxLength(60)
    ),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const query = interaction.options.getString('query', true).trim();
    if (!query) {
      await interaction.reply('Give a character or tag to search for.');
      return;
    }

    await sendPixivResult(interaction, query);
  },
};
