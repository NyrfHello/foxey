import {
  ApplicationIntegrationType,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import {
  getPixivArtworkPage,
  getRandomPixivPost,
  type PixivSort,
} from '../../../pixiv.js';
import { buildPixivMessage, type PixivCardOptions } from '../../../poster.js';
import { recordPostFetchFailure, recordPostSent } from '../../../stats.js';
import { logger } from '../../../utils/logger.js';

const PIXIV_BUTTON_WITH_FLAGS = /^pixiv:([0-9]+):([0-3]):([\s\S]+)$/;
const PIXIV_BUTTON_LEGACY = /^pixiv:([0-9]+):([\s\S]+)$/;
const PIXIV_PAGE_BUTTON = /^pixivpage:([0-9]+):(\d+)$/;

function decodePixivFlags(flagChar: string): PixivCardOptions {
  const bits = Number(flagChar);
  return {
    sort: (bits & 1) !== 0 ? 'popular' : 'newest',
    hideAi: (bits & 2) !== 0,
  };
}

function findShuffleMetaFromMessage(interaction: ButtonInteraction): {
  query: string;
  options: PixivCardOptions;
} | null {
  for (const top of interaction.message.components) {
    const raw = top.toJSON() as {
      components?: Array<{ components?: Array<{ custom_id?: string }> }>;
    };
    for (const child of raw.components ?? []) {
      for (const item of child.components ?? []) {
        const id = item.custom_id;
        if (!id || !id.startsWith('pixiv:')) continue;
        const m = PIXIV_BUTTON_WITH_FLAGS.exec(id);
        if (m) {
          return { query: m[3], options: decodePixivFlags(m[2]) };
        }
        const legacy = PIXIV_BUTTON_LEGACY.exec(id);
        if (legacy) {
          return { query: legacy[2], options: {} };
        }
      }
    }
  }
  return null;
}

async function sendPixivResult(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
  query: string,
  options: PixivCardOptions & { avoidPostId?: string }
): Promise<void> {
  await interaction.deferReply();

  let post;
  try {
    post = await getRandomPixivPost(query, options);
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
      options.avoidPostId
        ? `Could not find another artwork on Pixiv for \`${query}\`.`
        : `Could not find an artwork on Pixiv for \`${query}\`.`
    );
    return;
  }

  await interaction.editReply(
    buildPixivMessage(post, query, {
      sort: options.sort,
      hideAi: options.hideAi,
    })
  );
  recordPostSent();
}

/** Handles the Shuffle button on a Pixiv card (supports both current and legacy IDs). */
export async function handlePixivShuffleButton(
  interaction: ButtonInteraction
): Promise<void> {
  const modern = PIXIV_BUTTON_WITH_FLAGS.exec(interaction.customId);
  if (modern) {
    const [, previousPostId, flagChar, query] = modern;
    await sendPixivResult(interaction, query, {
      ...decodePixivFlags(flagChar),
      avoidPostId: previousPostId,
    });
    return;
  }

  const legacy = PIXIV_BUTTON_LEGACY.exec(interaction.customId);
  if (legacy) {
    const [, previousPostId, query] = legacy;
    await sendPixivResult(interaction, query, { avoidPostId: previousPostId });
  }
}

/** Handles the Previous/Next page buttons on a multi-page Pixiv card. */
export async function handlePixivPageButton(
  interaction: ButtonInteraction
): Promise<void> {
  const match = PIXIV_PAGE_BUTTON.exec(interaction.customId);
  if (!match) {
    return;
  }

  const [, id, pageStr] = match;
  const page = Number(pageStr);
  const meta = findShuffleMetaFromMessage(interaction);

  await interaction.deferUpdate();

  const post = await getPixivArtworkPage(id, page);
  if (!post) {
    await interaction.followUp({
      content: 'Could not load that page from Pixiv.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.editReply({
    ...buildPixivMessage(post, meta?.query ?? '', meta?.options ?? {}),
    attachments: [],
  });
}

/**
 * /p <query> [sort] [hide_ai]
 * Sends a random Pixiv artwork matching a character or tag.
 */
export const pCommand = {
  data: new SlashCommandBuilder()
    .setName('p')
    .setDescription('Send a random Pixiv artwork for a character or tag')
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
    )
    .addStringOption((option) =>
      option
        .setName('sort')
        .setDescription('Pick from newest or popular artworks (default: newest)')
        .setRequired(false)
        .addChoices(
          { name: 'Newest', value: 'newest' },
          { name: 'Popular', value: 'popular' }
        )
    )
    .addBooleanOption((option) =>
      option
        .setName('hide_ai')
        .setDescription('Skip AI-generated artworks')
        .setRequired(false)
    ),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const query = interaction.options.getString('query', true).trim();
    if (!query) {
      await interaction.reply('Give a character or tag to search for.');
      return;
    }

    const sort = (interaction.options.getString('sort') ?? 'newest') as PixivSort;
    const hideAi = interaction.options.getBoolean('hide_ai') ?? false;
    await sendPixivResult(interaction, query, { sort, hideAi });
  },
};
