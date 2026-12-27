import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  ContainerBuilder,
  escapeMarkdown,
  MediaGalleryBuilder,
  MessageFlags,
  Routes,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  type ButtonInteraction,
  type SendableChannels,
} from 'discord.js';
import type { DanbooruPost, DanbooruRatingFilter } from './danbooru.js';
import type { PixivPost, PixivSort } from './pixiv.js';
import { settings } from './settings.js';
import { recordPostSent } from './stats.js';
import { logger } from './utils/logger.js';
import {
  getRandomPost,
  searchRandomPost,
  type RedditPost,
} from './reddit.js';

/**
 * IDs of posts we already sent, kept strictly in memory (never written to
 * disk) to preserve privacy. Resets when the bot restarts.
 */
const MAX_REMEMBERED_POSTS = 500;
const recentPostIds = new Set<string>();

/** The last post sent, kept in memory so /lastpost can show it. */
export interface LastPostEntry {
  post: RedditPost;
  channelId: string | null;
  sentAt: number;
}

let lastPostOverall: LastPostEntry | null = null;
const lastPostByChannel = new Map<string, LastPostEntry>();

/** Remembers a post that was just sent for /lastpost. */
export function rememberLastPost(
  post: RedditPost,
  channelId: string | null
): void {
  const entry: LastPostEntry = {
    post,
    channelId,
    sentAt: Date.now(),
  };

  lastPostOverall = entry;
  if (channelId) {
    lastPostByChannel.set(channelId, entry);
  }
}

/** Gets the last post for a channel, falling back to the latest anywhere. */
export function getLastPost(channelId: string | null): LastPostEntry | null {
  if (channelId) {
    const fromChannel = lastPostByChannel.get(channelId);
    if (fromChannel) {
      return fromChannel;
    }
  }

  return lastPostOverall;
}

/** Adds a post ID to the in-memory LRU list and keeps it bounded. */
function rememberPost(postId: string): void {
  recentPostIds.delete(postId);
  recentPostIds.add(postId);

  if (recentPostIds.size > MAX_REMEMBERED_POSTS) {
    const oldest = recentPostIds.values().next().value;
    if (oldest !== undefined) {
      recentPostIds.delete(oldest);
    }
  }
}

/**
 * What gets sent to Discord for a post.
 *
 * This uses Discord's "Components V2" message format. A Container with an
 * accent color gives us the Reddit-orange stripe around the card, and a
 * Media Gallery shows the post's image inside the card.
 */
export interface PostMessagePayload {
  flags: MessageFlags.IsComponentsV2;
  components: ContainerBuilder[];
}

const MAX_BUTTON_URL_LENGTH = 512;

/** Formats upvote counts compactly (e.g. 1420 -> "1.4k", 1500000 -> "1.5M"). */
function formatUpvotes(count: number): string {
  const safe = Number.isFinite(count) ? Math.trunc(count) : 0;
  const abs = Math.abs(safe);

  if (abs >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }

  if (abs >= 1_000) {
    const thousands = Math.round(safe / 100) / 10;
    if (Math.abs(thousands) >= 1_000) {
      return `${(thousands / 1_000).toFixed(1).replace(/\.0$/, '')}M`;
    }
    return `${thousands.toFixed(1).replace(/\.0$/, '')}k`;
  }

  return String(safe);
}

function isValidHttpUrl(url: string): boolean {
  return (
    url.length > 0 &&
    url.length <= MAX_BUTTON_URL_LENGTH &&
    (url.startsWith('https://') || url.startsWith('http://'))
  );
}

/** Builds the visual card (orange container + text + media gallery + controls). */
function buildPostCard(
  post: RedditPost,
  mediaUrl: string | null
): ContainerBuilder {
  const container = new ContainerBuilder().setAccentColor(0xff4500); // Reddit orange

  // Make the title safe for Discord markdown but keep it clickable.
  const title = escapeMarkdown(post.title.slice(0, 250))
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`### [${title}](${post.permalink})`)
  );

  if (mediaUrl) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems((item) =>
        item
          .setURL(mediaUrl)
          .setDescription(post.title.slice(0, 1024))
      )
    );
  }

  const subredditUrl = `https://www.reddit.com/r/${encodeURIComponent(post.subreddit)}`;
  const subredditText = `[r/${post.subreddit}](${subredditUrl})`;
  const authorText = /^[A-Za-z0-9_-]+$/.test(post.author)
    ? `[u/${post.author}](https://www.reddit.com/user/${encodeURIComponent(post.author)})`
    : `u/${escapeMarkdown(post.author || '[deleted]')}`;

  container.addSeparatorComponents(
    new SeparatorBuilder()
      .setDivider(true)
      .setSpacing(SeparatorSpacingSize.Small)
  );

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `-# ${subredditText} • ${authorText} • ${formatUpvotes(post.upvotes)} upvotes`
    )
  );

  const buttons: ButtonBuilder[] = [
    new ButtonBuilder()
      .setCustomId(`shuffle:${post.subreddit}:${post.id}`)
      .setEmoji('🔀')
      .setStyle(ButtonStyle.Secondary),
  ];

  if (isValidHttpUrl(post.permalink)) {
    buttons.push(
      new ButtonBuilder()
        .setLabel('Open post')
        .setURL(post.permalink)
        .setStyle(ButtonStyle.Link)
    );
  }

  if (mediaUrl && isValidHttpUrl(mediaUrl)) {
    buttons.push(
      new ButtonBuilder()
        .setLabel('Image')
        .setURL(mediaUrl)
        .setStyle(ButtonStyle.Link)
    );
  }

  buttons.push(
    new ButtonBuilder()
      .setCustomId('card:delete')
      .setEmoji('🗑️')
      .setStyle(ButtonStyle.Secondary)
  );

  container.addActionRowComponents(
    new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)
  );

  return container;
}

/** Handles the Delete button on a post card (anyone who can click it). */
export async function handleDeleteCardButton(
  interaction: ButtonInteraction
): Promise<void> {
  if (interaction.customId !== 'card:delete') {
    return;
  }

  await interaction.deferUpdate();

  // Prefer the interaction webhook (works in uncached DMs, group DMs, and
  // user-installed servers where message.delete() fails with ChannelNotCached
  // or Missing Access), then fall back to the channel REST route.
  try {
    await interaction.deleteReply();
  } catch (webhookError) {
    try {
      await interaction.client.rest.delete(
        Routes.channelMessage(interaction.channelId, interaction.message.id)
      );
    } catch (channelError) {
      logger.error('Could not delete card message via webhook', webhookError);
      logger.error('Could not delete card message via channel', channelError);
      await interaction.followUp({
        content: 'Could not delete this card here.',
        flags: MessageFlags.Ephemeral,
      });
    }
  }
}

export interface PixivMessagePayload {
  flags: MessageFlags.IsComponentsV2;
  components: ContainerBuilder[];
  files: AttachmentBuilder[];
}

export interface PixivCardOptions {
  sort?: PixivSort;
  hideAi?: boolean;
}

function encodePixivFlags(options: PixivCardOptions): number {
  return (options.sort === 'popular' ? 1 : 0) | (options.hideAi ? 2 : 0);
}

/** Builds a Pixiv Components V2 card with optional multi-page navigation. */
export function buildPixivMessage(
  post: PixivPost,
  query: string,
  options: PixivCardOptions = {}
): PixivMessagePayload {
  const container = new ContainerBuilder().setAccentColor(0x0096fa); // Pixiv blue

  const title = escapeMarkdown(post.title.slice(0, 250))
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`### [${title}](${post.permalink})`)
  );

  container.addMediaGalleryComponents(
    new MediaGalleryBuilder().addItems((item) =>
      item
        .setURL(`attachment://${post.filename}`)
        .setDescription(post.title.slice(0, 1024))
    )
  );

  const safeAuthor = escapeMarkdown(post.author.slice(0, 80))
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
  const authorText = /^[0-9]+$/.test(post.authorId)
    ? `[${safeAuthor}](https://www.pixiv.net/users/${post.authorId})`
    : safeAuthor;

  container.addSeparatorComponents(
    new SeparatorBuilder()
      .setDivider(true)
      .setSpacing(SeparatorSpacingSize.Small)
  );

  const ratingBadge = post.isNsfw ? '18+ • ' : '';
  const pageBadge =
    post.pageCount > 1 ? ` • ${post.page + 1}/${post.pageCount}` : '';

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `-# Pixiv • ${ratingBadge}${authorText} • ${formatUpvotes(post.likes)} likes • ${formatUpvotes(post.bookmarks)} bookmarks${pageBadge}`
    )
  );

  const buttons: ButtonBuilder[] = [];
  const flags = encodePixivFlags(options);
  const shuffleId = `pixiv:${post.id}:${flags}:${query.trim()}`;
  if (shuffleId.length <= 100) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(shuffleId)
        .setEmoji('🔀')
        .setStyle(ButtonStyle.Secondary)
    );
  }

  if (post.pageCount > 1) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`pixivpage:${post.id}:${post.page - 1}`)
        .setLabel('◀')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(post.page <= 0),
      new ButtonBuilder()
        .setCustomId(`pixivpage:${post.id}:${post.page + 1}`)
        .setLabel('▶')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(post.page >= post.pageCount - 1)
    );
  }

  if (isValidHttpUrl(post.permalink)) {
    buttons.push(
      new ButtonBuilder()
        .setLabel(post.pageCount > 1 ? 'Pixiv' : 'Open on Pixiv')
        .setURL(post.permalink)
        .setStyle(ButtonStyle.Link)
    );
  }

  buttons.push(
    new ButtonBuilder()
      .setCustomId('card:delete')
      .setEmoji('🗑️')
      .setStyle(ButtonStyle.Secondary)
  );

  container.addActionRowComponents(
    new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)
  );

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    files: [new AttachmentBuilder(post.imageBuffer, { name: post.filename })],
  };
}

function encodeDanbooruRating(rating: DanbooruRatingFilter): string {
  if (rating === 'sfw') return 's';
  if (rating === 'nsfw') return 'n';
  return 'a';
}

/** Builds a Danbooru Components V2 card with the image attached directly. */
export function buildDanbooruMessage(
  post: DanbooruPost,
  query: string,
  rating: DanbooruRatingFilter
): PixivMessagePayload {
  const container = new ContainerBuilder().setAccentColor(0x0075f8);

  const label = escapeMarkdown(post.tagLabel.slice(0, 100))
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`### [${label}](${post.permalink})`)
  );

  container.addMediaGalleryComponents(
    new MediaGalleryBuilder().addItems((item) =>
      item
        .setURL(`attachment://${post.filename}`)
        .setDescription(post.tagLabel.slice(0, 1024))
    )
  );

  container.addSeparatorComponents(
    new SeparatorBuilder()
      .setDivider(true)
      .setSpacing(SeparatorSpacingSize.Small)
  );

  const ratingBadge = post.isNsfw ? '18+ • ' : '';
  const safeArtist = escapeMarkdown(post.artist.slice(0, 60));

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `-# Danbooru • ${ratingBadge}by ${safeArtist} • ${formatUpvotes(post.score)} score`
    )
  );

  const buttons: ButtonBuilder[] = [];
  const shuffleId = `danbooru:${post.id}:${encodeDanbooruRating(rating)}:${query.trim()}`;
  if (shuffleId.length <= 100) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(shuffleId)
        .setEmoji('🔀')
        .setStyle(ButtonStyle.Secondary)
    );
  }

  if (isValidHttpUrl(post.permalink)) {
    buttons.push(
      new ButtonBuilder()
        .setLabel('Danbooru')
        .setURL(post.permalink)
        .setStyle(ButtonStyle.Link)
    );
  }

  if (post.sourceUrl && isValidHttpUrl(post.sourceUrl)) {
    buttons.push(
      new ButtonBuilder()
        .setLabel('Source')
        .setURL(post.sourceUrl)
        .setStyle(ButtonStyle.Link)
    );
  }

  buttons.push(
    new ButtonBuilder()
      .setCustomId('card:delete')
      .setEmoji('🗑️')
      .setStyle(ButtonStyle.Secondary)
  );

  container.addActionRowComponents(
    new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)
  );

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    files: [new AttachmentBuilder(post.imageBuffer, { name: post.filename })],
  };
}

/** Builds the message for a post: its image in the orange card. */
export function buildPostMessage(post: RedditPost): PostMessagePayload {
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [buildPostCard(post, post.imageUrl)],
  };
}

/** Builds a small test card for /testpost. */
export function buildTestMessage(): PostMessagePayload {
  const container = new ContainerBuilder().setAccentColor(0xff4500);

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      '## Test card\nIf you can see this, the bot can send cards in this channel.'
    )
  );

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
  };
}

/**
 * Fetches a random usable post from one subreddit and remembers it.
 * Returns null if no usable post was found.
 */
export async function fetchRandomPost(
  subreddit: string,
  avoidPostId?: string
): Promise<RedditPost | null> {
  const post = await getRandomPost(subreddit, recentPostIds, avoidPostId);

  if (!post) {
    return null;
  }

  rememberPost(post.id);
  return post;
}

/** Fetches a random matching post from a subreddit and remembers it. */
export async function fetchSearchPost(
  subreddit: string,
  keyword: string
): Promise<RedditPost | null> {
  const post = await searchRandomPost(subreddit, keyword, recentPostIds);

  if (!post) {
    return null;
  }

  rememberPost(post.id);
  return post;
}

/** Fetches a random post without remembering it (used by /preview). */
export async function previewRandomPost(
  subreddit: string
): Promise<RedditPost | null> {
  return getRandomPost(subreddit, recentPostIds);
}

/** Fetches a random post from the configured subreddits, trying each in random order. */
export async function fetchConfiguredRandomPost(): Promise<RedditPost | null> {
  const pool = [...settings.subreddits];

  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }

  for (const subreddit of pool) {
    const post = await fetchRandomPost(subreddit);
    if (post) {
      return post;
    }
  }

  return null;
}

/**
 * Sends a random post from a random configured subreddit to any
 * channel-like destination (server channel or a DM).
 */
export async function sendRandomPostToChannel(
  channel: SendableChannels
): Promise<RedditPost | null> {
  const post = await fetchConfiguredRandomPost();

  if (!post) {
    return null;
  }

  await channel.send(buildPostMessage(post));
  rememberLastPost(post, channel.id);
  recordPostSent();

  return post;
}

/**
 * Fetches a random post from a random configured subreddit
 * and sends it to the scheduled-posts channel.
 */
export async function sendRandomPost(
  client: Client,
  channelId: string = settings.channelId
): Promise<RedditPost | null> {
  const channel = await client.channels.fetch(channelId);

  if (!channel || !channel.isSendable()) {
    throw new Error(`Channel ${channelId} was not found or cannot receive messages`);
  }

  return sendRandomPostToChannel(channel);
}
