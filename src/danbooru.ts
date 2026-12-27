import { setDefaultResultOrder } from 'node:dns';
import { Agent, fetch as undiciFetch } from 'undici';

setDefaultResultOrder('ipv4first');
const danbooruDispatcher = new Agent({
  autoSelectFamily: true,
  autoSelectFamilyAttemptTimeout: 1000,
});

export type DanbooruRatingFilter = 'all' | 'sfw' | 'nsfw';

export interface DanbooruPost {
  id: string;
  tagLabel: string;
  artist: string;
  rating: string;
  isNsfw: boolean;
  score: number;
  permalink: string;
  sourceUrl?: string;
  imageBuffer: Buffer;
  filename: string;
}

const DANBOORU_BASE = 'https://danbooru.donmai.us';
const USER_AGENT = 'foxey-discord-bot/1.0';
const API_TIMEOUT_MS = 10_000;
const IMAGE_TIMEOUT_MS = 10_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CANDIDATE_TRIES = 6;
const MAX_REMEMBERED_IDS = 500;
const TAG_CACHE_TTL_MS = 60 * 60 * 1000;
const ALLOWED_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp']);

const recentDanbooruIds = new Set<string>();
const tagResolveCache = new Map<string, { tag: string; fetchedAt: number }>();

function rememberDanbooruId(id: string): void {
  recentDanbooruIds.delete(id);
  recentDanbooruIds.add(id);

  if (recentDanbooruIds.size > MAX_REMEMBERED_IDS) {
    const oldest = recentDanbooruIds.values().next().value;
    if (oldest !== undefined) {
      recentDanbooruIds.delete(oldest);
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

function normalizeTag(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_()\-:~*]/g, '');
}

function isAllowedImageUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'cdn.donmai.us' ||
        parsed.hostname.endsWith('.donmai.us'))
    );
  } catch {
    return false;
  }
}

function safeSourceUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length > 0 &&
    trimmed.length <= 512 &&
    (trimmed.startsWith('https://') || trimmed.startsWith('http://'))
  ) {
    return trimmed;
  }
  return undefined;
}

async function resolveTag(normalized: string): Promise<string | null> {
  const cached = tagResolveCache.get(normalized);
  if (cached && Date.now() - cached.fetchedAt < TAG_CACHE_TTL_MS) {
    return cached.tag;
  }

  const url =
    `${DANBOORU_BASE}/tags.json?search[name_matches]=${encodeURIComponent(`*${normalized}*`)}` +
    '&search[order]=count&limit=5';
  const response = await undiciFetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
    dispatcher: danbooruDispatcher,
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }

  const tags: any = await response.json();
  if (!Array.isArray(tags) || tags.length === 0) {
    return null;
  }

  // Prefer character tags (category 4) over general tags when available.
  const best =
    tags.find((t) => Number(t?.category) === 4 && typeof t?.name === 'string') ??
    tags.find((t) => typeof t?.name === 'string');

  if (!best) {
    return null;
  }

  tagResolveCache.set(normalized, { tag: best.name, fetchedAt: Date.now() });
  return best.name;
}

async function fetchPostsForTag(
  tag: string,
  rating: DanbooruRatingFilter
): Promise<any[]> {
  let tagsQuery = tag;
  if (rating === 'sfw') {
    tagsQuery = `${tag} rating:g`;
  } else if (rating === 'nsfw') {
    tagsQuery = `${tag} rating:e`;
  }

  const url =
    `${DANBOORU_BASE}/posts.json?tags=${encodeURIComponent(tagsQuery)}` +
    '&limit=25&random=true';

  const response = await undiciFetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
    dispatcher: danbooruDispatcher,
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Danbooru responded with ${response.status}`);
  }

  const json: any = await response.json();
  return Array.isArray(json) ? json : [];
}

async function downloadImage(
  id: string,
  url: string,
  fallbackExt: string
): Promise<{ buffer: Buffer; filename: string } | null> {
  if (!isAllowedImageUrl(url)) {
    return null;
  }

  const response = await undiciFetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    dispatcher: danbooruDispatcher,
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  let ext = fallbackExt === 'jpeg' ? 'jpg' : fallbackExt;
  if (contentType.startsWith('image/jpeg')) ext = 'jpg';
  else if (contentType.startsWith('image/png')) ext = 'png';
  else if (contentType.startsWith('image/webp')) ext = 'webp';
  else {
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

  return { buffer, filename: `danbooru-${id}.${ext}` };
}

/**
 * Searches Danbooru for a random character artwork (supports SFW and 18+
 * with no login required). Auto-resolves natural names if an exact tag misses.
 */
export async function getRandomDanbooruPost(
  query: string,
  avoidPostId?: string,
  rating: DanbooruRatingFilter = 'all'
): Promise<DanbooruPost | null> {
  const normalized = normalizeTag(query);
  if (!normalized) {
    return null;
  }

  let activeTag = normalized;
  let rawPosts = await fetchPostsForTag(activeTag, rating);

  if (rawPosts.length === 0 && !normalized.includes('*')) {
    const resolved = await resolveTag(normalized);
    if (resolved && resolved !== activeTag) {
      activeTag = resolved;
      rawPosts = await fetchPostsForTag(activeTag, rating);
    }
  }

  const usable = rawPosts.filter((item) => {
    const id = String(item?.id ?? '');
    const ext = String(item?.file_ext ?? '').toLowerCase();
    const imgUrl = item?.large_file_url ?? item?.file_url;
    return (
      /^[0-9]+$/.test(id) &&
      ALLOWED_EXTS.has(ext) &&
      typeof imgUrl === 'string' &&
      isAllowedImageUrl(imgUrl) &&
      (!avoidPostId || id !== avoidPostId)
    );
  });

  if (usable.length === 0) {
    return null;
  }

  const recencyOrder = buildRecencyOrder(recentDanbooruIds);
  const fresh = usable.filter((item) => !recentDanbooruIds.has(String(item.id)));
  const stale = usable
    .filter((item) => recentDanbooruIds.has(String(item.id)))
    .sort(
      (a, b) =>
        (recencyOrder.get(String(a.id)) ?? 0) -
        (recencyOrder.get(String(b.id)) ?? 0)
    );
  const candidates = [...shuffle(fresh), ...stale].slice(0, MAX_CANDIDATE_TRIES);

  for (const item of candidates) {
    const id = String(item.id);
    const preferredUrl = String(item.large_file_url ?? item.file_url);
    const ext = String(item.file_ext ?? 'jpg').toLowerCase();

    try {
      const image = await downloadImage(id, preferredUrl, ext);
      if (!image) {
        continue;
      }

      rememberDanbooruId(id);
      const rawRating = String(item.rating ?? 'g');
      const artistList = String(item.tag_string_artist ?? '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);

      return {
        id,
        tagLabel: activeTag.replace(/_/g, ' '),
        artist: artistList[0]?.replace(/_/g, ' ') || 'unknown',
        rating: rawRating,
        isNsfw: rawRating === 'q' || rawRating === 'e',
        score: Number(item.score ?? 0),
        permalink: `${DANBOORU_BASE}/posts/${id}`,
        sourceUrl: safeSourceUrl(item.source),
        imageBuffer: image.buffer,
        filename: image.filename,
      };
    } catch {
      // Try next candidate if one image host request times out or fails.
    }
  }

  return null;
}
