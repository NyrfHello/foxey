import {
  MessageFlags,
  type Interaction,
  type InteractionReplyOptions,
} from 'discord.js';
import { handleDeleteCardButton } from '../../poster.js';
import { recordCommandUse, recordError } from '../../stats.js';
import { commandMap } from '../commands/index.js';
import { handleHelpButton } from '../commands/info/help.js';
import { handleDanbooruShuffleButton } from '../commands/posts/d.js';
import {
  handlePixivPageButton,
  handlePixivShuffleButton,
} from '../commands/posts/p.js';
import { handleShuffleButton } from '../commands/posts/shuffle.js';
import { logger } from '../../utils/logger.js';

/**
 * Returns true if Discord no longer accepts a response to this interaction.
 * This usually means the bot received the command too late (for example
 * because the network was slow) and the 3 second response window passed.
 */
function isExpiredInteractionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }

  const code = (error as { code?: unknown }).code;

  // 10062 = Unknown interaction, 40060 = Interaction already acknowledged.
  return code === 10062 || code === 40060;
}

/**
 * Runs whenever someone uses a slash command.
 * Finds the matching command in our list and calls its execute().
 */
export async function handleInteractionCreate(
  interaction: Interaction
): Promise<void> {
  // Handle buttons on /help and post cards.
  if (interaction.isButton()) {
    if (interaction.customId.startsWith('help:')) {
      try {
        await handleHelpButton(interaction);
      } catch (error) {
        if (!isExpiredInteractionError(error)) {
          logger.error('Help button failed', error);
        }
      }
      return;
    }

    if (interaction.customId.startsWith('shuffle:')) {
      try {
        await handleShuffleButton(interaction);
      } catch (error) {
        if (!isExpiredInteractionError(error)) {
          logger.error('Shuffle button failed', error);
          recordError('Shuffle button failed');
          if (interaction.deferred && !interaction.replied) {
            await interaction
              .editReply('Something went wrong while shuffling.')
              .catch(() => {});
          }
        }
      }
      return;
    }
    if (interaction.customId.startsWith('pixiv:')) {
      try {
        await handlePixivShuffleButton(interaction);
      } catch (error) {
        if (!isExpiredInteractionError(error)) {
          logger.error('Pixiv shuffle button failed', error);
          recordError('Pixiv shuffle button failed');
          if (interaction.deferred && !interaction.replied) {
            await interaction
              .editReply('Something went wrong while shuffling.')
              .catch(() => {});
          }
        }
      }
      return;
    }

    if (interaction.customId.startsWith('pixivpage:')) {
      try {
        await handlePixivPageButton(interaction);
      } catch (error) {
        if (!isExpiredInteractionError(error)) {
          logger.error('Pixiv page button failed', error);
          recordError('Pixiv page button failed');
        }
      }
      return;
    }

    if (interaction.customId.startsWith('danbooru:')) {
      try {
        await handleDanbooruShuffleButton(interaction);
      } catch (error) {
        if (!isExpiredInteractionError(error)) {
          logger.error('Danbooru shuffle button failed', error);
          recordError('Danbooru shuffle button failed');
          if (interaction.deferred && !interaction.replied) {
            await interaction
              .editReply('Something went wrong while shuffling.')
              .catch(() => {});
          }
        }
      }
      return;
    }

    if (interaction.customId === 'card:delete') {
      try {
        await handleDeleteCardButton(interaction);
      } catch (error) {
        if (!isExpiredInteractionError(error)) {
          logger.error('Delete card button failed', error);
          recordError('Delete card button failed');
        }
      }
      return;
    }
    return;
  }

  // Ignore anything that is not a slash command (selects, etc.)
  if (!interaction.isChatInputCommand()) {
    return;
  }

  const command = commandMap.get(interaction.commandName);
  if (!command) {
    logger.error('Unknown slash command');
    return;
  }

  // Anonymous usage log: no usernames, servers, or subreddit names.
  logger.commandUsed(interaction.commandName);
  recordCommandUse(interaction.commandName);

  try {
    await command.execute(interaction);
  } catch (error) {
    // If the interaction already expired, there is nothing we can reply to.
    if (isExpiredInteractionError(error)) {
      return;
    }

    logger.error(`Command /${interaction.commandName} failed`, error);
    recordError('Command failed');

    // Tell the user something went wrong, without crashing the bot.
    const reply: InteractionReplyOptions = {
      content: 'Something went wrong while running that command.',
      flags: MessageFlags.Ephemeral,
    };

    try {
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(reply);
      } else {
        await interaction.reply(reply);
      }
    } catch (replyError) {
      // The error reply itself can fail if the interaction expired meanwhile.
      if (!isExpiredInteractionError(replyError)) {
        logger.error('Could not send command error reply', replyError);
      }
    }
  }
}
