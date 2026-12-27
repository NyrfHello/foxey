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
  /** Direct proxy URL (preferred, fast) when available. */
  imageUrl?: string;
  /** Attached image fallback when the mirror is unreachable. */
  imageBuffer?: Buffer;
  filename?: string;
}

const PIXIV_SEARCH_URL = 'https://www.pixiv.net/ajax/search/artworks';
const PIXIV_ILLUST_URL = 'https://www.pixiv.net/ajax/illust';
const PIXIV_REFERER = 'https://www.pixiv.net/';
const USER_AGENT = 'foxey-discord-bot/1.0';
const PIXIV_PROXY_HOST = 'i.pixiv.cat';
const API_TIMEOUT_MS = 10_000;
const PROXY_CHECK_TIMEOUT_MS = 5_000;
const IMAGE_TIMEOUT_MS = 8_000;
const MAX_CANDIDATE_TRIES = 5;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_REMEMBERED_IDS = 500;
const MAX_SEARCH_PAGE = 50;
const PAGE_SIZE = 60;
const COOKIE_COOLDOWN_MS = 60 * 60 * 1000;

let cookieBlockedUntil = 0;
const recentPixivIds = new Set<string>();

function shouldSendPixivCookie(): boolean {
  const session = config.pixivSessionId;
  return Boolean(
    session && !/[\r\n;]/.test(session) && Date.now() >= cookieBlockedUntil
  );
}

function pixivApiHeaders(includeCookie: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Referer: PIXIV_REFERER,
  };
  if (includeCookie) {
    headers.Cookie = `PHPSESSID=${config.pixivSessionId}`;
  }
  return headers;
}

/**
 * Fetches JSON from www.pixiv.net. If Cloudflare rejects the web PHPSESSID
 * cookie with HTTP 403, stops sending it for 1h and retries unauthenticated
 * (SFW-only) instead of failing every /p request.
 */
async function fetchPixivJson(url: string): Promise<any | null> {
  let useCookie = shouldSendPixivCookie();

  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await undiciFetch(url, {
      headers: pixivApiHeaders(useCookie),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
      dispatcher: pixivDispatcher,
    });

    if (response.status === 403 && useCookie) {
      await response.body?.cancel().catch(() => {});
      cookieBlockedUntil = Date.now() + COOKIE_COOLDOWN_MS;
      useCookie = false;
      logger.info(
        'Pixiv rejected PHPSESSID cookie (HTTP 403); falling back to unauthenticated SFW search for 1h'
      );
      continue;
    }

    if (response.status === 429) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Pixiv responded with 429');
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Pixiv responded with ${response.status}`);
    }

    return await response.json();
  }

  return null;
}

function rememberPixivId(id: string): void {
  recentPixivIds.delete(id);
  recentPixivIds.add(id);

  if (recentPixivIds.size > MAX_REMEMBERED_IDS) {
    const oldest = recentPixivIds.values().next().value;
    if (oldest !== undefined) {
      recentPixivIds.delete(oldest);
    }
  }
}

function buildRecencyOrder(ids: Set<string>): Map<string, number> {
  const order = new Map<string, number>();
  let index = 0;
  for (const id of ids) {
    order.set(id, index++);
  }
  return order;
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

function toProxyImageUrl(url: string): string | null {
  if (!isAllowedImageUrl(url)) {
    return null;
  }

  const parsed = new URL(url);
  parsed.hostname = PIXIV_PROXY_HOST;
  return parsed.href;
}

async function isProxyImageAvailable(url: string): Promise<boolean> {
  try {
    const response = await undiciFetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Range: 'bytes=0-0',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(PROXY_CHECK_TIMEOUT_MS),
      dispatcher: pixivDispatcher,
    });

    const contentType = (
      response.headers.get('content-type') ?? ''
    ).toLowerCase();
    await response.body?.cancel().catch(() => {});

    return (
      response.ok &&
      contentType.startsWith('image/') &&
      !contentType.startsWith('image/gif')
    );
  } catch {
    return false;
  }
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

  let json: any;
  try {
    json = await fetchPixivJson(`${PIXIV_ILLUST_URL}/${id}`);
  } catch (error) {
    if (error instanceof Error && error.message.includes('429')) {
      throw error;
    }
    return null;
  }

  const body = json?.body;
  if (!body || json.error) {
    return null;
  }

  // Skip only animated ugoira (illustType 2), since Discord can't render zip frames.
  if (Number(body.illustType) === 2) {
    return null;
  }

  const regularUrl = body.urls?.regular;
  const smallUrl = body.urls?.small;

  let imageUrl: string | undefined;
  let imageBuffer: Buffer | undefined;
  let filename: string | undefined;

  // Prefer the high-res i.pixiv.cat mirror with a header-only check (fast,
  // zero full-image upload from the server). Fall back to attaching urls.small
  // directly from i.pximg.net if the mirror fails.
  if (typeof regularUrl === 'string') {
    const proxyUrl = toProxyImageUrl(regularUrl);
    if (proxyUrl && (await isProxyImageAvailable(proxyUrl))) {
      imageUrl = proxyUrl;
    }
  }

  if (!imageUrl) {
    const fallbackUrl =
      typeof smallUrl === 'string'
        ? smallUrl
        : typeof regularUrl === 'string'
          ? regularUrl
          : null;
    if (!fallbackUrl) {
      return null;
    }

    const image = await fetchPixivImage(id, fallbackUrl);
    if (!image) {
      return null;
    }
    imageBuffer = image.buffer;
    filename = image.filename;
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
    imageUrl,
    imageBuffer,
    filename,
  };
}

async function fetchSearchPage(
  encodedQuery: string,
  page: number
): Promise<{ items: any[]; total: number }> {
  const url =
    `${PIXIV_SEARCH_URL}/${encodedQuery}` +
    `?word=${encodedQuery}&order=date_d&mode=all&p=${page}&s_mode=s_tag&type=all`;
  const json = await fetchPixivJson(url);

  if (!json || json.error) {
    throw new Error('Pixiv returned an error payload');
  }

  const items: any[] = Array.isArray(json.body?.illustManga?.data)
    ? json.body.illustManga.data
    : [];
  const total = Number(json.body?.illustManga?.total ?? items.length);
  return { items, total };
}

function filterPixivPool(rawList: any[], avoidPostId?: string): any[] {
  return rawList.filter((item) => {
    const id = typeof item?.id === 'string' ? item.id : '';
    return (
      /^[0-9]+$/.test(id) &&
      Number(item.illustType) !== 2 &&
      (!avoidPostId || id !== avoidPostId)
    );
  });
}

/**
 * Searches Pixiv for any still artwork (SFW, plus R-18/R-18G when Pixiv
 * accepts PIXIV_PHPSESSID). If Cloudflare rejects the web cookie with HTTP 403,
 * falls back automatically to unauthenticated SFW search.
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
  const firstPage = await fetchSearchPage(encoded, 1);
  let pool = filterPixivPool(firstPage.items, avoidPostId);

  if (pool.length === 0) {
    return null;
  }

  let fresh = pool.filter((item) => !recentPixivIds.has(item.id));

  // If page 1 has been exhausted and more pages exist, sample a later page.
  const maxPage = Math.min(
    MAX_SEARCH_PAGE,
    Math.ceil(firstPage.total / PAGE_SIZE)
  );
  if (fresh.length === 0 && maxPage > 1) {
    const nextPage = 2 + Math.floor(Math.random() * (maxPage - 1));
    try {
      const extraPage = await fetchSearchPage(encoded, nextPage);
      const extraPool = filterPixivPool(extraPage.items, avoidPostId);
      if (extraPool.length > 0) {
        pool = extraPool;
        fresh = pool.filter((item) => !recentPixivIds.has(item.id));
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('429')) {
        throw error;
      }
    }
  }

  const recencyOrder = buildRecencyOrder(recentPixivIds);
  const stale = pool
    .filter((item) => recentPixivIds.has(item.id))
    .sort(
      (a, b) =>
        (recencyOrder.get(a.id) ?? 0) - (recencyOrder.get(b.id) ?? 0)
    );
  const candidates = [...shuffle(fresh), ...stale].slice(0, MAX_CANDIDATE_TRIES);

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
