import type { FeedItem } from '../types.ts';
import { parseReleaseName } from './release-parser.ts';

function decodeXmlEntities(input: string): string {
  return input
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

function extractTag(block: string, tagName: string): string | undefined {
  const re = new RegExp(`<${tagName}(?:\\s+[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = re.exec(block);
  return m ? decodeXmlEntities(m[1]) : undefined;
}

function extractAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(tag)) !== null) {
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

export function parseTorrentFeedXml(xml: string): FeedItem[] {
  const items: FeedItem[] = [];
  const itemRe = /<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi;
  let match: RegExpExecArray | null;

  while ((match = itemRe.exec(xml)) !== null) {
    const block = match[1];
    const title = extractTag(block, 'title');
    if (!title) continue;

    let link = extractTag(block, 'link') ?? '';
    if (!link) {
      const linkTag = /<link\b([^>]*)\/?\s*>/i.exec(block);
      if (linkTag) {
        const attrs = extractAttrs(linkTag[1]);
        link = attrs.href ?? '';
      }
    }

    let magnetUri = link.startsWith('magnet:?') ? link : undefined;
    let torrentUrl =
      link && !link.startsWith('magnet:?') && link.endsWith('.torrent') ? link : undefined;
    let sizeBytes: number | undefined;
    let seeders: number | undefined;
    let leechers: number | undefined;
    let infoHash: string | undefined;

    const encMatch = /<enclosure\b([^>]*)\/?\s*>/i.exec(block);
    if (encMatch) {
      const attrs = extractAttrs(encMatch[1]);
      if (attrs.url) {
        if (attrs.url.startsWith('magnet:?')) magnetUri = attrs.url;
        else torrentUrl = attrs.url;
      }
      if (attrs.length && /^\d+$/.test(attrs.length)) {
        sizeBytes = Number(attrs.length);
      }
    }

    // Standard Torznab attributes
    const torznabRe = /<torznab:attr\b([^>]*)\/?\s*>/gi;
    let tz: RegExpExecArray | null;
    while ((tz = torznabRe.exec(block)) !== null) {
      const attrs = extractAttrs(tz[1]);
      const name = attrs.name?.toLowerCase();
      const val = attrs.value ?? '';
      if (name === 'magneturl' && val.startsWith('magnet:?')) magnetUri = val;
      if (name === 'infohash' && val) infoHash = val.toLowerCase();
      if (name === 'seeders' && /^\d+$/.test(val)) seeders = Number(val);
      if (name === 'peers' && /^\d+$/.test(val)) leechers = Number(val);
      if (name === 'size' && /^\d+$/.test(val)) sizeBytes = Number(val);
    }

    // Generic optional seeders/leechers/infoHash tags
    const rawSeeders = extractTag(block, '[a-z0-9_]+:seeders') ?? extractTag(block, 'seeders');
    if (rawSeeders && /^\d+$/.test(rawSeeders)) seeders = Number(rawSeeders);

    const rawLeechers = extractTag(block, '[a-z0-9_]+:leechers') ?? extractTag(block, 'leechers');
    if (rawLeechers && /^\d+$/.test(rawLeechers)) leechers = Number(rawLeechers);

    const rawHash = extractTag(block, '[a-z0-9_]+:infoHash') ?? extractTag(block, 'infoHash');
    if (rawHash && /^[0-9a-fA-F]{40}$/.test(rawHash)) infoHash = rawHash.toLowerCase();

    const pubDate = extractTag(block, 'pubDate') ?? extractTag(block, 'published');

    items.push({
      title,
      link: link || magnetUri || torrentUrl || '',
      magnetUri,
      torrentUrl,
      infoHash,
      sizeBytes,
      seeders,
      leechers,
      pubDate,
      parsedRelease: parseReleaseName(title),
    });
  }

  return items;
}

export async function fetchTorrentFeed(
  feedUrl: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<FeedItem[]> {
  if (!/^https?:\/\//i.test(feedUrl)) {
    throw new Error(`Feed URL must use http:// or https://, got: ${feedUrl}`);
  }
  const res = await fetchFn(feedUrl, {
    headers: {
      Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml',
      'User-Agent': 'AnimeSubStudio/1.0',
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    throw new Error(`Feed request failed with HTTP ${res.status} ${res.statusText}`);
  }
  const xml = await res.text();
  return parseTorrentFeedXml(xml);
}
