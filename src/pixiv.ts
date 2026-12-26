import { setDefaultResultOrder } from 'node:dns';
import { Agent, fetch as undiciFetch } from 'undici';
import { config } from './config.js';
import { logger } from './utils/logger.js';

setDefaultResultOrder('ipv4first');
const pixivDispatcher = new Agent({
  autoSelectFamily: true,
  autoSelectFamilyAttemptTimeout: 1000,
});

export interface PixivPost {
  id: string;
  title: string;
  author: string;
  authorId: string;
  permalink: string;
  likes: number;
  bookmarks: number;
  isNsfw: boolean;
  imageBuffer: Buffer;
  filename: string;
}

function pixivApiHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Referer: PIXIV_REFERER,
  };
  const session = config.pixivSessionId;
  // Reject control chars or semicolons to prevent cookie header injection.
  if (session && !/[\r\n;]/.test(session)) {
    headers.Cookie = `PHPSESSID=${session}`;
  }
  return headers;
}

const PIXIV_SEARCH_URL = 'https://www.pixiv.net/ajax/search/artworks';
const PIXIV_ILLUST_URL = 'https://www.pixiv.net/ajax/illust';
const PIXIV_REFERER = 'https://www.pixiv.net/';
const USER_AGENT = 'foxey-discord-bot/1.0';
const API_TIMEOUT_MS = 10_000;
const IMAGE_TIMEOUT_MS = 15_000;
const MAX_CANDIDATE_TRIES = 5;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_REMEMBERED_IDS = 100;

const recentPixivIds = new Set<string>();

function rememberPixivId(id: string): void {
  recentPixivIds.add(id);

  if (recentPixivIds.size > MAX_REMEMBERED_IDS) {
    const oldest = recentPixivIds.values().next().value;
    if (oldest !== undefined) {
      recentPixivIds.delete(oldest);
    }
  }
}

function shuffle<T>(items: T[]): T[] {
  const result = [...items];

  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }

  return result;
}

function isAllowedImageUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'i.pximg.net';
  } catch {
    return false;
  }
}

function extensionForContentType(contentType: string): string | null {
  if (contentType.startsWith('image/jpeg')) return 'jpg';
  if (contentType.startsWith('image/png')) return 'png';
  if (contentType.startsWith('image/webp')) return 'webp';
  return null;
}

async function fetchPixivImage(
  id: string,
  url: string
): Promise<{ buffer: Buffer; filename: string } | null> {
  if (!isAllowedImageUrl(url)) {
    return null;
  }

  const response = await undiciFetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Referer: PIXIV_REFERER,
    },
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    dispatcher: pixivDispatcher,
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  const ext = extensionForContentType(contentType);

  if (!ext) {
    await response.body?.cancel().catch(() => {});
    return null;
  }

  const contentLength = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
    await response.body?.cancel().catch(() => {});
    return null;
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) {
    return null;
  }

  return { buffer, filename: `pixiv-${id}.${ext}` };
}

async function fetchPixivIllust(
  id: string,
  avoidPostId?: string
): Promise<PixivPost | null> {
  if (avoidPostId && id === avoidPostId) {
    return null;
  }

  const response = await undiciFetch(`${PIXIV_ILLUST_URL}/${id}`, {
    headers: pixivApiHeaders(),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
    dispatcher: pixivDispatcher,
  });

  if (response.status === 429) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Pixiv responded with 429');
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }

  const json: any = await response.json();
  const body = json?.body;
  if (!body || json.error) {
    return null;
  }

  // Skip only animated ugoira (illustType 2), since Discord can't render zip frames.
  if (Number(body.illustType) === 2) {
    return null;
  }

  const imageUrl = body.urls?.regular;
  if (typeof imageUrl !== 'string') {
    return null;
  }

  const image = await fetchPixivImage(id, imageUrl);
  if (!image) {
    return null;
  }

  return {
    id,
    title: String(body.title ?? '').trim() || 'Untitled',
    author: String(body.userName ?? '').trim() || 'Unknown',
    authorId: String(body.userId ?? '').trim(),
    permalink: `https://www.pixiv.net/artworks/${id}`,
    likes: Number(body.likeCount ?? 0),
    bookmarks: Number(body.bookmarkCount ?? 0),
    isNsfw: Number(body.xRestrict) >= 1,
    imageBuffer: image.buffer,
    filename: image.filename,
  };
}

/**
 * Searches Pixiv for any still artwork (SFW, R-18, R-18G, AI, manga page 0)
 * matching a character/tag query. Note: Pixiv itself only returns 18+ results
 * when PIXIV_PHPSESSID is set for an account with R-18 viewing enabled.
 */
export async function getRandomPixivPost(
  query: string,
  avoidPostId?: string
): Promise<PixivPost | null> {
  const trimmed = query.trim();
  if (!trimmed) {
    return null;
  }

  const encoded = encodeURIComponent(trimmed);
  const url =
    `${PIXIV_SEARCH_URL}/${encoded}` +
    `?word=${encoded}&order=date_d&mode=all&p=1&s_mode=s_tag&type=all`;

  const response = await undiciFetch(url, {
    headers: pixivApiHeaders(),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
    dispatcher: pixivDispatcher,
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Pixiv responded with ${response.status}`);
  }

  const json: any = await response.json();
  if (!json || json.error) {
    throw new Error('Pixiv returned an error payload');
  }

  const rawList: any[] = Array.isArray(json.body?.illustManga?.data)
    ? json.body.illustManga.data
    : [];

  const pool = rawList.filter((item) => {
    const id = typeof item?.id === 'string' ? item.id : '';
    return (
      /^[0-9]+$/.test(id) &&
      Number(item.illustType) !== 2 &&
      (!avoidPostId || id !== avoidPostId)
    );
  });

  if (pool.length === 0) {
    return null;
  }

  const fresh = pool.filter((item) => !recentPixivIds.has(item.id));
  const stale = pool.filter((item) => recentPixivIds.has(item.id));
  const candidates = [...shuffle(fresh), ...shuffle(stale)].slice(
    0,
    MAX_CANDIDATE_TRIES
  );

  for (const item of candidates) {
    try {
      const post = await fetchPixivIllust(item.id, avoidPostId);
      if (post) {
        rememberPixivId(post.id);
        return post;
      }
    } catch (error) {
      logger.error('Pixiv artwork fetch failed', error);
      if (error instanceof Error && error.message.includes('429')) {
        throw error;
      }
    }
  }

  return null;
}
