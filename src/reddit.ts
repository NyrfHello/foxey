import { setDefaultResultOrder } from 'node:dns';
import { Agent, fetch as undiciFetch } from 'undici';
import { recordPostFetchFailure } from './stats.js';
import { logger } from './utils/logger.js';

// Prefer IPv4 on networks where IPv6 stalls, and allow enough time for
// Happy Eyeballs to complete slower mobile/ISP handshakes.
setDefaultResultOrder('ipv4first');
const apiDispatcher = new Agent({
  autoSelectFamily: true,
  autoSelectFamilyAttemptTimeout: 1000,
});

/**
 * A Reddit post, trimmed down to only the fields the bot needs.
 * Keeping our own type means the rest of the code never deals with
 * Reddit's huge raw JSON.
 */
export interface RedditPost {
  id: string;
  title: string;
  author: string;
  subreddit: string;
  permalink: string;
  /** Direct image URL. */
  imageUrl: string;
  upvotes: number;
}

/*
 * Where posts come from.
 *
 * Reddit's own API now returns 403 to unauthenticated requests from many
 * servers, and Reddit has stopped handing out new API apps
 * ("Max clients have been reached").
 *
 * Arctic Shift is a free Reddit archive with a public API and no API key:
 * https://arctic-shift.photon-reddit.com
 * We download recent posts from a subreddit and pick one at random.
 */
const ARCTIC_SHIFT_URL = 'https://arctic-shift.photon-reddit.com/api/posts/search';
const ARCTIC_SHIFT_BY_ID_URL = 'https://arctic-shift.photon-reddit.com/api/posts/ids';
const MEME_API_URL = 'https://meme-api.com/gimme';
const MEME_API_COUNT = 50;
const REDDIT_SHORT_LINK_ID = /redd\.it\/([A-Za-z0-9]+)/i;

/** How many posts to ask for per request (Arctic Shift allows up to 100). */
const POSTS_PER_REQUEST = 100;

/** How many recent posts to collect before picking one (10 pages = 1000). */
const MAX_POSTS_TO_SEARCH = 1000;

/**
 * Only ask for the fields we need. This makes each request faster and
 * smaller.
 */
const SEARCH_FIELDS =
  'id,title,author,subreddit,url,post_hint,score,created_utc';

/** How many times to retry when an upstream API has a transient error. */
const MAX_TRIES = 2;

/** Request timeout for upstream post APIs. */
const API_TIMEOUT_MS = 10_000;

/** Maximum legitimate redirects to follow before aborting. */
const MAX_REDIRECTS = 5;

/** Skip Arctic Shift for this long after it fails so requests stay snappy. */
const ARCTIC_SHIFT_COOLDOWN_MS = 10 * 60 * 1000;
let arcticShiftCooldownUntil = 0;

function isArcticShiftCoolingDown(): boolean {
  return Date.now() < arcticShiftCooldownUntil;
}

function markArcticShiftDown(): void {
  const alreadyCoolingDown = isArcticShiftCoolingDown();
  arcticShiftCooldownUntil = Date.now() + ARCTIC_SHIFT_COOLDOWN_MS;
  if (!alreadyCoolingDown) {
    logger.info('Arctic Shift unavailable; using meme-api.com for 10m');
  }
}

function markArcticShiftUp(): void {
  arcticShiftCooldownUntil = 0;
}

// Identify the bot to the API. Change the username part if you like.
const USER_AGENT = 'foxey-discord-bot/1.0 (by /u/your_reddit_name)';

const IMAGE_EXTENSION = /\.(jpg|jpeg|png|webp)(\?.*)?$/i;
const GIF_EXTENSION = /\.gif(\?.*)?$/i;

/** How long to wait when checking whether an image link still works. */
const IMAGE_CHECK_TIMEOUT_MS = 5_000;

/** How many random image links to test before giving up. */
const MAX_IMAGE_CHECKS = 10;

/** Waits for the given number of milliseconds. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Checks whether an image link still works.
 *
 * Some archived posts point at images that Reddit has since removed, so the
 * link returns 404. Discord would then show a blank/broken image. We ask for
 * only the first byte to keep this cheap, then cancel the download.
 */
async function isImageAvailable(url: string): Promise<boolean> {
  try {
    const response = await undiciFetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Range: 'bytes=0-0',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(IMAGE_CHECK_TIMEOUT_MS),
      dispatcher: apiDispatcher,
    });

    const contentType = (
      response.headers.get('content-type') ?? ''
    ).toLowerCase();

    // We only need the headers, so stop the download immediately.
    if (response.body) {
      await response.body.cancel().catch(() => {});
    }

    return (
      response.ok &&
      contentType.startsWith('image/') &&
      !contentType.startsWith('image/gif')
    );
  } catch {
    // Timeouts and network errors count as "not usable".
    return false;
  }
}

/** Returns a shuffled copy of an array, so picks stay random. */
function shuffle<T>(items: T[]): T[] {
  const result = [...items];

  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }

  return result;
}

class NonRetryableError extends Error {}

/** Fetches JSON while rejecting redirect loops immediately instead of looping. */
async function fetchJsonWithRedirects(url: string): Promise<any> {
  const visited = new Set<string>();
  let currentUrl = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    visited.add(currentUrl);

    const response = await undiciFetch(currentUrl, {
      headers: { 'User-Agent': USER_AGENT },
      redirect: 'manual',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
      dispatcher: apiDispatcher,
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get('location');

      if (!location) {
        throw new NonRetryableError(
          `Arctic Shift returned ${response.status} without a Location header`
        );
      }

      const nextUrl = new URL(location, currentUrl).href;

      if (visited.has(nextUrl)) {
        throw new NonRetryableError(
          `Arctic Shift redirect loop (HTTP ${response.status})`
        );
      }

      if (hop === MAX_REDIRECTS) {
        throw new NonRetryableError(
          `Arctic Shift exceeded ${MAX_REDIRECTS} redirects`
        );
      }

      currentUrl = nextUrl;
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw new NonRetryableError(
          `Arctic Shift responded with ${response.status}`
        );
      }
      throw new Error(`Arctic Shift responded with ${response.status}`);
    }

    const json: any = await response.json();

    if (json.error) {
      throw new Error(`Arctic Shift error: ${json.error}`);
    }

    return json;
  }

  throw new NonRetryableError(
    `Arctic Shift exceeded ${MAX_REDIRECTS} redirects`
  );
}

/** Calls the archive API, retrying transient failures and failing fast on redirect loops. */
async function fetchArcticShift(url: string): Promise<any> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    try {
      return await fetchJsonWithRedirects(url);
    } catch (error) {
      if (error instanceof NonRetryableError) {
        logger.error(error.message);
        throw error;
      }

      lastError = error;
      logger.error(`Attempt ${attempt}/${MAX_TRIES} failed`, error);

      if (attempt < MAX_TRIES) {
        // Small pause before retrying, so we don't hammer the API.
        await sleep(500);
      }
    }
  }

  throw lastError;
}

/** Fallback source of live Reddit posts when Arctic Shift is unavailable. */
async function fetchMemeApiPosts(subreddit: string): Promise<any[]> {
  const url = `${MEME_API_URL}/${encodeURIComponent(subreddit)}/${MEME_API_COUNT}`;
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    try {
      const response = await undiciFetch(url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
        dispatcher: apiDispatcher,
      });

      // meme-api returns 400 when a subreddit has no image posts (or does not
      // exist in some cases), 403 for restricted/private subreddits, and 404
      // when missing — none of those are transient fetch errors.
      if (
        response.status === 400 ||
        response.status === 403 ||
        response.status === 404
      ) {
        await response.body?.cancel().catch(() => {});
        return [];
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`meme-api responded with ${response.status}`);
      }

      const json: any = await response.json();
      const items: any[] = Array.isArray(json.memes)
        ? json.memes
        : json && typeof json === 'object' && json.postLink
          ? [json]
          : [];

      const posts: any[] = [];
      for (const item of items) {
        const match =
          typeof item?.postLink === 'string'
            ? REDDIT_SHORT_LINK_ID.exec(item.postLink)
            : null;
        if (!match) continue;

        const id = match[1];
        const postSubreddit = String(item.subreddit ?? subreddit);

        posts.push({
          id,
          title: String(item.title ?? ''),
          author: String(item.author ?? '[deleted]'),
          subreddit: postSubreddit,
          permalink: `https://www.reddit.com/r/${postSubreddit}/comments/${id}`,
          url: item.url,
          score: Number(item.ups ?? 0),
        });
      }

      return posts;
    } catch (error) {
      lastError = error;
      if (attempt < MAX_TRIES) {
        await sleep(500);
      }
    }
  }

  throw lastError;
}

/**
 * Downloads one page of newest posts from a subreddit.
 * Passing "before" asks for posts older than that timestamp.
 */
async function fetchPostPage(
  subreddit: string,
  before: number | null
): Promise<any[]> {
  let url =
    `${ARCTIC_SHIFT_URL}?subreddit=${encodeURIComponent(subreddit)}` +
    `&limit=${POSTS_PER_REQUEST}&sort=desc&fields=${SEARCH_FIELDS}`;

  if (before !== null) {
    url += `&before=${before}`;
  }

  const json = await fetchArcticShift(url);
  return Array.isArray(json.data) ? json.data : [];
}

/**
 * Downloads up to 1000 recent posts from one subreddit so the bot has a big
 * pool to pick from, instead of only the newest 100.
 */
async function fetchRecentPosts(subreddit: string): Promise<any[]> {
  const posts: any[] = [];
  const seenIds = new Set<string>();
  let before: number | null = null;

  while (posts.length < MAX_POSTS_TO_SEARCH) {
    let page: any[];

    try {
      page = await fetchPostPage(subreddit, before);
    } catch (error) {
      // Keep whatever we already got if an older page fails.
      if (posts.length === 0) {
        throw error;
      }
      break;
    }

    if (page.length === 0) {
      break;
    }

    let added = 0;

    for (const post of page) {
      const id = String(post.id);
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      posts.push(post);
      added++;
    }

    // Stop if the page added nothing new (avoids repeating forever).
    if (added === 0) {
      break;
    }

    const oldest = Number(page[page.length - 1]?.created_utc);
    if (!Number.isFinite(oldest)) {
      break;
    }

    before = oldest - 1;

    if (page.length < POSTS_PER_REQUEST) {
      break;
    }
  }

  return posts;
}

/**
 * Returns the post's image URL, or null if the post is not a normal
 * image (GIFs, videos, text posts, and external links are skipped).
 */
function extractImageUrl(raw: any): string | null {
  if (typeof raw.url !== 'string') {
    return null;
  }

  const url = raw.url;

  // GIF posts are skipped for now; only still images are posted.
  if (GIF_EXTENSION.test(url)) {
    return null;
  }

  if (raw.post_hint === 'image' || IMAGE_EXTENSION.test(url)) {
    return url;
  }

  return null;
}

/** Converts Reddit's raw JSON into our small RedditPost object. */
function toRedditPost(raw: any): RedditPost | null {
  const imageUrl = extractImageUrl(raw);

  if (!imageUrl) {
    return null;
  }

  let permalink = `https://www.reddit.com/r/${raw.subreddit}/comments/${raw.id}`;

  if (typeof raw.permalink === 'string') {
    permalink = raw.permalink.startsWith('http')
      ? raw.permalink
      : `https://www.reddit.com${raw.permalink}`;
  }

  return {
    id: String(raw.id),
    title: String(raw.title),
    author: String(raw.author),
    subreddit: String(raw.subreddit),
    permalink,
    imageUrl,
    upvotes: Number(raw.ups ?? raw.score ?? 0),
  };
}

export interface SubredditSummary {
  /** How many recent posts the archive returned. */
  checked: number;
  /** How many of those are still-image posts Foxey could use. */
  imagePosts: number;
}

/** Quick check used by /health to see if the archive API responds. */
export async function checkArchiveHealth(): Promise<{
  ok: boolean;
  latencyMs: number;
}> {
  const startedAt = Date.now();

  try {
    const response = await undiciFetch(
      `${ARCTIC_SHIFT_URL}?subreddit=aww&limit=1&fields=id`,
      {
        headers: { 'User-Agent': USER_AGENT },
        redirect: 'manual',
        signal: AbortSignal.timeout(6000),
        dispatcher: apiDispatcher,
      }
    );

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, latencyMs: Date.now() - startedAt };
    }

    const json: any = await response.json();
    const ok = Array.isArray(json.data);
    if (ok) {
      markArcticShiftUp();
    }
    return {
      ok,
      latencyMs: Date.now() - startedAt,
    };
  } catch {
    return { ok: false, latencyMs: Date.now() - startedAt };
  }
}

/** Fetches raw posts from Arctic Shift (when not cooling down), falling back to meme-api.com. */
async function fetchPostsWithFallback(
  subreddit: string,
  fullArchive: boolean
): Promise<any[]> {
  if (!isArcticShiftCoolingDown()) {
    try {
      let posts: any[];
      if (fullArchive) {
        posts = await fetchRecentPosts(subreddit);
      } else {
        const json = await fetchArcticShift(
          `${ARCTIC_SHIFT_URL}?subreddit=${encodeURIComponent(subreddit)}` +
            `&limit=${POSTS_PER_REQUEST}&sort=desc&fields=${SEARCH_FIELDS}`
        );
        posts = Array.isArray(json.data) ? json.data : [];
      }
      markArcticShiftUp();
      return posts;
    } catch {
      markArcticShiftDown();
    }
  }

  return fetchMemeApiPosts(subreddit);
}

/** Checks whether a subreddit has recent image posts in the archive (or fallback API). */
export async function getSubredditSummary(
  subreddit: string
): Promise<SubredditSummary | null> {
  let rawPosts: any[];

  try {
    rawPosts = await fetchPostsWithFallback(subreddit, false);
  } catch (error) {
    logger.error('Could not fetch subreddit info', error);
    return null;
  }

  const imagePosts = rawPosts
    .map(toRedditPost)
    .filter((post: RedditPost | null) => post !== null).length;

  return { checked: rawPosts.length, imagePosts };
}

/** Fetches one post by its Reddit ID. Returns null if missing or not a still image. */
export async function getPostById(id: string): Promise<RedditPost | null> {
  try {
    const json = await fetchArcticShift(
      `${ARCTIC_SHIFT_BY_ID_URL}?ids=${encodeURIComponent(id)}`
    );
    markArcticShiftUp();
    const raw = Array.isArray(json.data) ? json.data[0] : null;
    const post = raw ? toRedditPost(raw) : null;

    if (!post) {
      return null;
    }

    return (await isImageAvailable(post.imageUrl)) ? post : null;
  } catch (error) {
    logger.error('Could not fetch post by id', error);
    recordPostFetchFailure();
    return null;
  }
}

async function getRandomPostMatching(
  subreddit: string,
  recentPostIds: Set<string>,
  titleIncludes: string | null = null,
  avoidPostId?: string
): Promise<RedditPost | null> {
  let rawPosts: any[];

  try {
    rawPosts = await fetchPostsWithFallback(subreddit, true);
  } catch (error) {
    logger.error('Could not fetch posts', error);
    recordPostFetchFailure();
    return null;
  }

  const matching = rawPosts
    .map(toRedditPost)
    .filter((post): post is RedditPost => {
      if (!post) return false;
      if (avoidPostId && post.id === avoidPostId) return false;
      if (
        titleIncludes &&
        !post.title.toLowerCase().includes(titleIncludes)
      ) {
        return false;
      }
      return true;
    });

  if (matching.length === 0) {
    return null;
  }

  // Prefer unseen posts first; if a small fallback pool has been exhausted,
  // pick the least-recently-seen posts first (still excluding avoidPostId).
  const recencyOrder = new Map<string, number>();
  let orderIndex = 0;
  for (const id of recentPostIds) {
    recencyOrder.set(id, orderIndex++);
  }

  const fresh = matching.filter((post) => !recentPostIds.has(post.id));
  const stale = matching
    .filter((post) => recentPostIds.has(post.id))
    .sort(
      (a, b) =>
        (recencyOrder.get(a.id) ?? 0) - (recencyOrder.get(b.id) ?? 0)
    );
  const ordered = [...shuffle(fresh), ...stale].slice(0, MAX_IMAGE_CHECKS);

  for (const post of ordered) {
    if (await isImageAvailable(post.imageUrl)) {
      return post;
    }
  }

  return null;
}

/**
 * Gets one random image post from a subreddit that was not posted recently.
 *
 * How it works:
 *   1. download recent posts (up to 1000 from Arctic Shift, or up to 50 from
 *      meme-api.com when Arctic Shift is unavailable)
 *   2. filter to still images (no GIFs/videos) and exclude avoidPostId
 *   3. prefer posts not in recentPostIds, falling back to older posts if the
 *      pool is small
 *   4. try up to 10 candidates in order, checking each image link still works
 */
export async function getRandomPost(
  subreddit: string,
  recentPostIds: Set<string>,
  avoidPostId?: string
): Promise<RedditPost | null> {
  return getRandomPostMatching(subreddit, recentPostIds, null, avoidPostId);
}

/** Gets a random still-image post whose title includes the keyword. */
export async function searchRandomPost(
  subreddit: string,
  keyword: string,
  recentPostIds: Set<string>
): Promise<RedditPost | null> {
  const needle = keyword.trim().toLowerCase();
  if (!needle) {
    return null;
  }
  return getRandomPostMatching(subreddit, recentPostIds, needle);
}
