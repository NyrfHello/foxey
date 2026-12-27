import { setDefaultResultOrder } from 'node:dns';
import { Agent, fetch as undiciFetch } from 'undici';
import { config } from './config.js';
import { logger } from './utils/logger.js';

setDefaultResultOrder('ipv4first');
const pixivDispatcher = new Agent({
  autoSelectFamily: true,
  autoSelectFamilyAttemptTimeout: 1000,
});

export type PixivSort = 'newest' | 'popular';

export interface PixivPost {
  id: string;
  title: string;
  author: string;
  authorId: string;
  permalink: string;
  likes: number;
  bookmarks: number;
  isNsfw: boolean;
  page: number;
  pageCount: number;
  imageBuffer: Buffer;
  filename: string;
}

export interface PixivSearchOptions {
  avoidPostId?: string;
  sort?: PixivSort;
  hideAi?: boolean;
}

const PIXIV_SEARCH_URL = 'https://www.pixiv.net/ajax/search/artworks';
const PIXIV_ILLUST_URL = 'https://www.pixiv.net/ajax/illust';
const PIXIV_REFERER = 'https://www.pixiv.net/';
const PIXIV_PROXY_HOST = 'i.pixiv.cat';
const USER_AGENT = 'foxey-discord-bot/1.0';
const API_TIMEOUT_MS = 10_000;
const MIRROR_IMAGE_TIMEOUT_MS = 10_000;
const FALLBACK_IMAGE_TIMEOUT_MS = 8_000;
const MAX_CANDIDATE_TRIES = 5;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_REMEMBERED_IDS = 500;
const MAX_SEARCH_PAGE = 50;
const PAGE_SIZE = 60;
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_SEARCH_CACHE_ENTRIES = 100;
const COOKIE_COOLDOWN_MS = 60 * 60 * 1000;

interface SearchCacheEntry {
  items: any[];
  popular: any[];
  total: number;
  fetchedAt: number;
}

let cookieBlockedUntil = 0;
const recentPixivIds = new Set<string>();
const searchCache = new Map<string, SearchCacheEntry>();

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

function replacePageIndex(url: string, page: number): string {
  return url.replace(/_p\d+(_|\.)/, `_p${page}$1`);
}

async function fetchPixivImage(
  id: string,
  page: number,
  url: string,
  options: {
    allowHost: 'i.pximg.net' | 'i.pixiv.cat';
    sendReferer: boolean;
    timeoutMs: number;
  }
): Promise<{ buffer: Buffer; filename: string } | null> {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== options.allowHost) {
      return null;
    }
  } catch {
    return null;
  }

  const headers: Record<string, string> = { 'User-Agent': USER_AGENT };
  if (options.sendReferer) {
    headers.Referer = PIXIV_REFERER;
  }

  const response = await undiciFetch(url, {
    headers,
    signal: AbortSignal.timeout(options.timeoutMs),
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

  return { buffer, filename: `pixiv-${id}-p${page}.${ext}` };
}

async function fetchPixivIllust(
  id: string,
  page = 0,
  options: { avoidPostId?: string; hideAi?: boolean } = {}
): Promise<PixivPost | null> {
  if (options.avoidPostId && id === options.avoidPostId) {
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

  if (options.hideAi && Number(body.aiType) === 2) {
    return null;
  }

  const pageCount = Math.max(1, Number(body.pageCount ?? 1));
  const safePage = Math.max(0, Math.min(page, pageCount - 1));
  const regularUrl =
    typeof body.urls?.regular === 'string'
      ? replacePageIndex(body.urls.regular, safePage)
      : null;
  const smallUrl =
    typeof body.urls?.small === 'string'
      ? replacePageIndex(body.urls.small, safePage)
      : null;

  // Always upload bytes directly to Discord as an attachment (Discord's media
  // proxy can fail to load external Pixiv mirror URLs). Download high-res
  // regular via the fast i.pixiv.cat mirror first, then fall back to small
  // directly from i.pximg.net.
  let image: { buffer: Buffer; filename: string } | null = null;

  if (regularUrl) {
    const proxyUrl = toProxyImageUrl(regularUrl);
    if (proxyUrl) {
      image = await fetchPixivImage(id, safePage, proxyUrl, {
        allowHost: PIXIV_PROXY_HOST,
        sendReferer: false,
        timeoutMs: MIRROR_IMAGE_TIMEOUT_MS,
      }).catch(() => null);
    }
  }

  if (!image && smallUrl) {
    image = await fetchPixivImage(id, safePage, smallUrl, {
      allowHost: 'i.pximg.net',
      sendReferer: true,
      timeoutMs: FALLBACK_IMAGE_TIMEOUT_MS,
    });
  }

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
    page: safePage,
    pageCount,
    imageBuffer: image.buffer,
    filename: image.filename,
  };
}

/** Fetches a specific page of an existing multi-page Pixiv artwork. */
export async function getPixivArtworkPage(
  id: string,
  page: number
): Promise<PixivPost | null> {
  if (!/^[0-9]+$/.test(id)) {
    return null;
  }
  return fetchPixivIllust(id, page);
}

async function fetchSearchPage(
  encodedQuery: string,
  page: number
): Promise<SearchCacheEntry> {
  const cacheKey = `${encodedQuery.toLowerCase()}|${page}`;
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < SEARCH_CACHE_TTL_MS) {
    return cached;
  }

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
  const popularRecent: any[] = Array.isArray(json.body?.popular?.recent)
    ? json.body.popular.recent
    : [];
  const popularPermanent: any[] = Array.isArray(json.body?.popular?.permanent)
    ? json.body.popular.permanent
    : [];
  const popular = [...popularRecent, ...popularPermanent];
  const total = Number(json.body?.illustManga?.total ?? items.length);

  const entry: SearchCacheEntry = {
    items,
    popular,
    total,
    fetchedAt: Date.now(),
  };

  searchCache.delete(cacheKey);
  searchCache.set(cacheKey, entry);
  if (searchCache.size > MAX_SEARCH_CACHE_ENTRIES) {
    const oldestKey = searchCache.keys().next().value;
    if (oldestKey !== undefined) {
      searchCache.delete(oldestKey);
    }
  }

  return entry;
}

function filterPixivPool(
  rawList: any[],
  avoidPostId?: string,
  hideAi = false
): any[] {
  const seen = new Set<string>();
  return rawList.filter((item) => {
    const id = typeof item?.id === 'string' ? item.id : '';
    if (
      !/^[0-9]+$/.test(id) ||
      seen.has(id) ||
      Number(item.illustType) === 2 ||
      (hideAi && Number(item.aiType) === 2) ||
      (avoidPostId && id === avoidPostId)
    ) {
      return false;
    }
    seen.add(id);
    return true;
  });
}

/**
 * Searches Pixiv for any still artwork (SFW, plus R-18/R-18G when Pixiv
 * accepts PIXIV_PHPSESSID). Caches search pages for 5m so shuffles skip the
 * search call, supports popular sorting from body.popular, and supports hideAi.
 */
export async function getRandomPixivPost(
  query: string,
  options: PixivSearchOptions = {}
): Promise<PixivPost | null> {
  const trimmed = query.trim();
  if (!trimmed) {
    return null;
  }

  const { avoidPostId, sort = 'newest', hideAi = false } = options;
  const encoded = encodeURIComponent(trimmed);
  const firstPage = await fetchSearchPage(encoded, 1);

  const sourceList =
    sort === 'popular' && firstPage.popular.length > 0
      ? firstPage.popular
      : firstPage.items;
  let pool = filterPixivPool(sourceList, avoidPostId, hideAi);

  if (pool.length === 0 && sort === 'popular' && firstPage.items.length > 0) {
    pool = filterPixivPool(firstPage.items, avoidPostId, hideAi);
  }

  if (pool.length === 0) {
    return null;
  }

  let fresh = pool.filter((item) => !recentPixivIds.has(item.id));

  // If page 1 has been exhausted and more pages exist, sample a later page.
  const maxPage = Math.min(
    MAX_SEARCH_PAGE,
    Math.ceil(firstPage.total / PAGE_SIZE)
  );
  if (fresh.length === 0 && sort === 'newest' && maxPage > 1) {
    const nextPage = 2 + Math.floor(Math.random() * (maxPage - 1));
    try {
      const extraPage = await fetchSearchPage(encoded, nextPage);
      const extraPool = filterPixivPool(extraPage.items, avoidPostId, hideAi);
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
      const post = await fetchPixivIllust(item.id, 0, { avoidPostId, hideAi });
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
