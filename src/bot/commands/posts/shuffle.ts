import {
  ApplicationIntegrationType,
  InteractionContextType,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import {
  buildPostMessage,
  fetchRandomPost,
  getLastPost,
  rememberLastPost,
} from '../../../poster.js';
import { recordPostSent } from '../../../stats.js';

/** Handles the Shuffle button accessory on a post card. */
export async function handleShuffleButton(
  interaction: ButtonInteraction
): Promise<void> {
  const match = /^shuffle:([A-Za-z0-9_]{1,32}):([A-Za-z0-9]{1,16})$/.exec(
    interaction.customId
  );

  if (!match) {
    return;
  }

  const [, subreddit, previousPostId] = match;
  await interaction.deferReply();

  const post = await fetchRandomPost(subreddit, previousPostId);

  if (!post) {
    await interaction.editReply(
      `Could not find another image post in r/${subreddit}.`
    );
    return;
  }

  await interaction.editReply(buildPostMessage(post));
  rememberLastPost(post, interaction.channelId);
  recordPostSent();
}

/**
 * /shuffle
 * Sends another random post from the same subreddit as the last post.
 */
export const shuffleCommand = {
  data: new SlashCommandBuilder()
    .setName('shuffle')
    .setDescription('Send a different random post from the previous subreddit')
    .setIntegrationTypes(
      ApplicationIntegrationType.GuildInstall,
      ApplicationIntegrationType.UserInstall
    )
    .setContexts(
      InteractionContextType.Guild,
      InteractionContextType.BotDM,
      InteractionContextType.PrivateChannel
    ),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply();

    const last = getLastPost(interaction.channelId);

    if (!last) {
      await interaction.editReply(
        'No previous post to shuffle from. Use `/post` or `/r` first.'
      );
      return;
    }

    const post = await fetchRandomPost(last.post.subreddit, last.post.id);

    if (!post) {
      await interaction.editReply(
        `Could not find another image post in r/${last.post.subreddit}.`
      );
      return;
    }

    await interaction.editReply(buildPostMessage(post));
    rememberLastPost(post, interaction.channelId);
    recordPostSent();
  },
};
