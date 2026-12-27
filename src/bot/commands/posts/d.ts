import {
  ApplicationIntegrationType,
  InteractionContextType,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import {
  getRandomDanbooruPost,
  type DanbooruRatingFilter,
} from '../../../danbooru.js';
import { buildDanbooruMessage } from '../../../poster.js';
import { recordPostFetchFailure, recordPostSent } from '../../../stats.js';
import { logger } from '../../../utils/logger.js';

const DANBOORU_BUTTON_ID = /^danbooru:([0-9]+):([asn]):([\s\S]+)$/;

function decodeRating(code: string): DanbooruRatingFilter {
  if (code === 's') return 'sfw';
  if (code === 'n') return 'nsfw';
  return 'all';
}

async function sendDanbooruResult(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
  query: string,
  rating: DanbooruRatingFilter,
  avoidPostId?: string
): Promise<void> {
  await interaction.deferReply();

  let post;
  try {
    post = await getRandomDanbooruPost(query, avoidPostId, rating);
  } catch (error) {
    logger.error('Could not fetch Danbooru posts', error);
    recordPostFetchFailure('Failed to fetch Danbooru post');
    await interaction.editReply(
      'Could not reach Danbooru right now. Try again in a moment.'
    );
    return;
  }

  if (!post) {
    await interaction.editReply(
      avoidPostId
        ? `Could not find another artwork on Danbooru for \`${query}\`.`
        : `Could not find an artwork on Danbooru for \`${query}\`.`
    );
    return;
  }

  await interaction.editReply(buildDanbooruMessage(post, query, rating));
  recordPostSent();
}

/** Handles the Shuffle button on a Danbooru card. */
export async function handleDanbooruShuffleButton(
  interaction: ButtonInteraction
): Promise<void> {
  const match = DANBOORU_BUTTON_ID.exec(interaction.customId);
  if (!match) {
    return;
  }

  const [, previousPostId, ratingCode, query] = match;
  await sendDanbooruResult(
    interaction,
    query,
    decodeRating(ratingCode),
    previousPostId
  );
}

/**
 * /d <query> [rating]
 * Sends a random Danbooru artwork matching a character or tag (supports SFW and 18+).
 */
export const dCommand = {
  data: new SlashCommandBuilder()
    .setName('d')
    .setDescription('Send a random Danbooru artwork (SFW and 18+, no login)')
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
        .setDescription('Character or tag, e.g. frieren or hu tao')
        .setRequired(true)
        .setMaxLength(60)
    )
    .addStringOption((option) =>
      option
        .setName('rating')
        .setDescription('Content rating filter (default: all)')
        .setRequired(false)
        .addChoices(
          { name: 'All (SFW + 18+)', value: 'all' },
          { name: 'SFW only', value: 'sfw' },
          { name: '18+ only', value: 'nsfw' }
        )
    ),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const query = interaction.options.getString('query', true).trim();
    if (!query) {
      await interaction.reply('Give a character or tag to search for.');
      return;
    }

    const rating = (interaction.options.getString('rating') ??
      'all') as DanbooruRatingFilter;
    await sendDanbooruResult(interaction, query, rating);
  },
};
