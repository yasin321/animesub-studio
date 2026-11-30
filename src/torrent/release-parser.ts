import type { FeedItem, ParsedRelease } from '../types.ts';

export interface EpisodeFilter {
  season?: number;
  part?: number;
  episode?: number;
  preferredResolution?: string;
}

export function parseReleaseName(rawName: string): ParsedRelease {
  const raw = rawName.trim();
  const baseNoExt = raw.replace(/\.(mkv|mp4|avi|webm|torrent)$/i, '');

  let working = baseNoExt;
  let group: string | undefined;

  const groupMatch = /^\[([^\]]+)\]\s*(.+)$/.exec(working);
  if (groupMatch) {
    group = groupMatch[1].trim();
    working = groupMatch[2].trim();
  }

  const crcMatch = /\[([0-9A-Fa-f]{8})\]\s*$/.exec(working);
  const crc32 = crcMatch ? crcMatch[1].toUpperCase() : undefined;

  const resMatch = /\b(2160p|4K|1080p|720p|480p)\b/i.exec(working);
  const resolution = resMatch ? resMatch[1].toUpperCase().replace('P', 'p') : undefined;

  const codecMatch = /\b(HEVC|x265|H\.?265|AV1|x264|H\.?264|AVC)\b/i.exec(working);
  const videoCodec = codecMatch ? codecMatch[1] : undefined;

  const audioMatch = /\b(Dual[- ]?Audio|Multi[- ]?Audio|Multi[- ]?Sub|FLAC|AAC|EAC3|OPUS)\b/i.exec(
    working,
  );
  const audioInfo = audioMatch ? audioMatch[1] : undefined;

  const sourceMatch = /\b(WEB-DL|WEBRip|BDRip|BluRay|BD|NF|CR|AMZN|DSNP)\b/i.exec(working);
  const source = sourceMatch ? sourceMatch[1] : undefined;

  let season: number | undefined;
  let part: number | undefined;
  let episode: number | undefined;
  let episodeEnd: number | undefined;
  let version: number | undefined;
  let isBatch = /\b(batch|complete|season\s*\d+)\b/i.test(working);

  const partMatch = /\bPart\s*0*(\d{1,2})\b/i.exec(working);
  if (partMatch) {
    part = Number.parseInt(partMatch[1], 10);
  }

  // S07E07 or S7E07v2
  const sxeMatch = /\bS0*(\d{1,2})E0*(\d{1,4})(?:v(\d+))?(?:-E?0*(\d{1,4}))?\b/i.exec(working);
  if (sxeMatch) {
    season = Number.parseInt(sxeMatch[1], 10);
    episode = Number.parseInt(sxeMatch[2], 10);
    if (sxeMatch[3]) version = Number.parseInt(sxeMatch[3], 10);
    if (sxeMatch[4]) {
      episodeEnd = Number.parseInt(sxeMatch[4], 10);
      isBatch = true;
    }
  } else {
    // Batch range: 01-12 or 01~12
    const rangeMatch = /(?:^|[\s\-[])0*(\d{1,3})\s*[-~]\s*0*(\d{1,3})(?=$|[\s\](])/.exec(working);
    if (rangeMatch && Number(rangeMatch[2]) > Number(rangeMatch[1])) {
      episode = Number.parseInt(rangeMatch[1], 10);
      episodeEnd = Number.parseInt(rangeMatch[2], 10);
      isBatch = true;
    } else {
      // Standard anime fansub: "Title - 07 (1080p)" or "Title - Ep 07v2"
      const epMatch =
        /(?:-\s*|\bEp(?:isode)?\.?\s*)0*(\d{1,4})(?:v(\d+))?(?=$|[\s(\[])/i.exec(working);
      if (epMatch) {
        episode = Number.parseInt(epMatch[1], 10);
        if (epMatch[2]) version = Number.parseInt(epMatch[2], 10);
      }
    }
  }

  // Clean title up to episode/tech tokens
  let title = working
    .replace(/\bS0*\d{1,2}E0*\d{1,4}.*$/i, '')
    .replace(/\s+-\s+\d{1,4}(?:v\d+)?.*$/i, '')
    .replace(/\bEp(?:isode)?\.?\s*\d{1,4}.*$/i, '')
    .replace(/(\(|\[).*$/, '')
    .replace(/[._]+/g, ' ')
    .trim();
  if (!title) title = working;

  const score = scoreRelease({
    group,
    resolution,
    videoCodec,
    audioInfo,
    source,
    version,
    isBatch,
  });

  return {
    raw,
    group,
    title,
    season,
    part,
    episode,
    episodeEnd,
    version,
    resolution,
    videoCodec,
    audioInfo,
    source,
    crc32,
    isBatch,
    score,
  };
}

function scoreRelease(parts: {
  group?: string;
  resolution?: string;
  videoCodec?: string;
  audioInfo?: string;
  source?: string;
  version?: number;
  isBatch: boolean;
}): number {
  let score = 50;
  if (parts.resolution === '1080p') score += 30;
  else if (parts.resolution === '2160p' || parts.resolution === '4K') score += 25;
  else if (parts.resolution === '720p') score += 15;
  else if (parts.resolution === '480p') score += 5;

  if (parts.videoCodec && /hevc|265|av1/i.test(parts.videoCodec)) score += 10;
  if (parts.audioInfo && /dual|multi/i.test(parts.audioInfo)) score += 8;
  if (parts.source && /bd|bluray|web-dl|nf|cr/i.test(parts.source)) score += 8;
  if (parts.version && parts.version > 1) score += parts.version * 2;
  if (parts.group) score += 5;
  if (parts.isBatch) score -= 5;
  return score;
}

export function matchesEpisodeFilter(
  parsed: ParsedRelease,
  filter?: EpisodeFilter,
): boolean {
  if (!filter) return true;
  if (filter.episode !== undefined) {
    if (parsed.episode === undefined) return false;
    if (parsed.episodeEnd !== undefined) {
      if (filter.episode < parsed.episode || filter.episode > parsed.episodeEnd) return false;
    } else if (parsed.episode !== filter.episode) {
      return false;
    }
  }
  if (filter.season !== undefined && parsed.season !== undefined) {
    if (parsed.season !== filter.season) return false;
  }
  if (filter.part !== undefined && parsed.part !== undefined) {
    if (parsed.part !== filter.part) return false;
  }
  return true;
}

export function pickBestFeedItem(
  items: FeedItem[],
  filter?: EpisodeFilter,
): FeedItem | null {
  const candidates = items.filter((item) => matchesEpisodeFilter(item.parsedRelease, filter));
  if (candidates.length === 0) return null;

  return candidates.sort((a, b) => {
    let scoreA = a.parsedRelease.score;
    let scoreB = b.parsedRelease.score;
    if (filter?.preferredResolution) {
      if (a.parsedRelease.resolution?.toLowerCase() === filter.preferredResolution.toLowerCase()) {
        scoreA += 25;
      }
      if (b.parsedRelease.resolution?.toLowerCase() === filter.preferredResolution.toLowerCase()) {
        scoreB += 25;
      }
    }
    const seedA = a.seeders ?? 0;
    const seedB = b.seeders ?? 0;
    if (seedA === 0 && seedB > 0) scoreB += 20;
    if (seedB === 0 && seedA > 0) scoreA += 20;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return seedB - seedA;
  })[0];
}
