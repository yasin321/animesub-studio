import crypto from 'node:crypto';
import type { SubtitleCue, SubtitleDocument, SubtitleFormat } from '../types.ts';
import { stripBidiControls } from './bidi.ts';
import { isNonTranslatableCue, isSignCue, stripAssTags } from './tags.ts';

export function parseAssTimestamp(raw: string): number {
  const m = /^\s*(\d+):(\d{1,2}):(\d{1,2})[.:](\d{1,3})\s*$/.exec(raw);
  if (!m) throw new Error(`Invalid ASS timestamp: "${raw}"`);
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  const seconds = Number(m[3]);
  const fracRaw = m[4];
  const ms =
    fracRaw.length === 2
      ? Number(fracRaw) * 10
      : fracRaw.length === 1
        ? Number(fracRaw) * 100
        : Number(fracRaw.slice(0, 3));
  return hours * 3_600_000 + minutes * 60_000 + seconds * 1_000 + ms;
}

export function formatAssTimestamp(totalMs: number): string {
  const clamped = Math.max(0, Math.round(totalMs));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1_000);
  const centis = Math.floor((clamped % 1_000) / 10);
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(centis).padStart(2, '0')}`;
}

export function parseSrtTimestamp(raw: string): number {
  const m = /^\s*(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})\s*$/.exec(raw);
  if (!m) throw new Error(`Invalid SRT/VTT timestamp: "${raw}"`);
  const hours = m[1] ? Number(m[1]) : 0;
  const minutes = Number(m[2]);
  const seconds = Number(m[3]);
  const ms = Number(m[4].padEnd(3, '0').slice(0, 3));
  return hours * 3_600_000 + minutes * 60_000 + seconds * 1_000 + ms;
}

export function formatSrtTimestamp(totalMs: number): string {
  const clamped = Math.max(0, Math.round(totalMs));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1_000);
  const ms = clamped % 1_000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function hashCueSource(cue: Pick<SubtitleCue, 'rawText' | 'actor' | 'style'>): string {
  return crypto
    .createHash('sha256')
    .update(`${cue.style}|${cue.actor}|${cue.rawText}`)
    .digest('hex')
    .slice(0, 16);
}

function splitFirstN(text: string, sep: string, n: number): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < n; i++) {
    const idx = text.indexOf(sep, start);
    if (idx === -1) break;
    parts.push(text.slice(start, idx));
    start = idx + sep.length;
  }
  parts.push(text.slice(start));
  return parts;
}

const DEFAULT_STYLES_HEADER = [
  'Name',
  'Fontname',
  'Fontsize',
  'PrimaryColour',
  'SecondaryColour',
  'OutlineColour',
  'BackColour',
  'Bold',
  'Italic',
  'Underline',
  'StrikeOut',
  'ScaleX',
  'ScaleY',
  'Spacing',
  'Angle',
  'BorderStyle',
  'Outline',
  'Shadow',
  'Alignment',
  'MarginL',
  'MarginR',
  'MarginV',
  'Encoding',
];

const DEFAULT_EVENTS_HEADER = [
  'Layer',
  'Start',
  'End',
  'Style',
  'Name',
  'MarginL',
  'MarginR',
  'MarginV',
  'Effect',
  'Text',
];

export function detectSubtitleFormat(content: string, fileName?: string): SubtitleFormat {
  if (fileName) {
    const lower = fileName.toLowerCase();
    if (lower.endsWith('.ass')) return 'ass';
    if (lower.endsWith('.ssa')) return 'ssa';
    if (lower.endsWith('.vtt')) return 'vtt';
    if (lower.endsWith('.srt')) return 'srt';
  }
  const clean = content.replace(/^\uFEFF/, '').trimStart();
  if (/^WEBVTT\b/i.test(clean)) return 'vtt';
  if (/\[Script Info\]/i.test(clean) && /\[Events\]/i.test(clean)) {
    return /\[V4\+ Styles\]/i.test(clean) ? 'ass' : 'ssa';
  }
  return 'srt';
}

export function parseAssDocument(rawContent: string, format: 'ass' | 'ssa' = 'ass'): SubtitleDocument {
  const clean = rawContent.replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/);

  const scriptInfo: Record<string, string> = {};
  let stylesHeader = [...DEFAULT_STYLES_HEADER];
  const styles: Record<string, string[]> = {};
  let eventsHeader = [...DEFAULT_EVENTS_HEADER];
  const cues: SubtitleCue[] = [];
  const extraSections: Array<{ name: string; lines: string[] }> = [];

  let currentSection = '';
  let currentExtra: { name: string; lines: string[] } | null = null;
  let nextCueId = 1;

  for (const rawLine of lines) {
    const line = rawLine;
    const trimmed = line.trim();
    if (!trimmed) continue;

    const sectionMatch = /^\[(.+)\]$/.exec(trimmed);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim();
      const lowerSec = currentSection.toLowerCase();
      if (
        lowerSec !== 'script info' &&
        lowerSec !== 'v4+ styles' &&
        lowerSec !== 'v4 styles' &&
        lowerSec !== 'events'
      ) {
        currentExtra = { name: currentSection, lines: [] };
        extraSections.push(currentExtra);
      } else {
        currentExtra = null;
      }
      continue;
    }

    if (currentExtra) {
      currentExtra.lines.push(line);
      continue;
    }

    const secLower = currentSection.toLowerCase();
    if (secLower === 'script info') {
      if (trimmed.startsWith(';') || trimmed.startsWith('!:')) continue;
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx > 0) {
        const key = trimmed.slice(0, colonIdx).trim();
        const val = trimmed.slice(colonIdx + 1).trim();
        scriptInfo[key] = val;
      }
      continue;
    }

    if (secLower === 'v4+ styles' || secLower === 'v4 styles') {
      if (/^Format:/i.test(trimmed)) {
        stylesHeader = trimmed
          .slice(7)
          .split(',')
          .map((s) => s.trim());
      } else if (/^Style:/i.test(trimmed)) {
        const fields = trimmed
          .slice(6)
          .split(',')
          .map((s) => s.trim());
        const nameIdx = stylesHeader.findIndex((h) => h.toLowerCase() === 'name');
        const name = fields[nameIdx >= 0 ? nameIdx : 0] || 'Default';
        styles[name] = fields;
      }
      continue;
    }

    if (secLower === 'events') {
      if (/^Format:/i.test(trimmed)) {
        eventsHeader = trimmed
          .slice(7)
          .split(',')
          .map((s) => s.trim());
        continue;
      }
      const eventMatch = /^(Dialogue|Comment):\s*(.*)$/i.exec(line);
      if (!eventMatch) continue;

      const kind: SubtitleCue['kind'] =
        eventMatch[1].toLowerCase() === 'comment' ? 'Comment' : 'Dialogue';
      const parts = splitFirstN(eventMatch[2], ',', eventsHeader.length - 1);
      const getField = (colName: string, fallback = '') => {
        const idx = eventsHeader.findIndex((h) => h.toLowerCase() === colName.toLowerCase());
        return idx >= 0 && parts[idx] !== undefined ? parts[idx].trim() : fallback;
      };

      const startRaw = getField('Start');
      const endRaw = getField('End');
      const startMs = parseAssTimestamp(startRaw);
      const endMs = parseAssTimestamp(endRaw);
      const rawText = getField('Text');

      const cue: SubtitleCue = {
        id: nextCueId++,
        kind,
        layer: Number.parseInt(getField('Layer', '0'), 10) || 0,
        startMs,
        endMs,
        style: getField('Style', 'Default'),
        actor: getField('Name', ''),
        marginL: Number.parseInt(getField('MarginL', '0'), 10) || 0,
        marginR: Number.parseInt(getField('MarginR', '0'), 10) || 0,
        marginV: Number.parseInt(getField('MarginV', '0'), 10) || 0,
        effect: getField('Effect', ''),
        rawText,
      };
      cue.isSign = isSignCue(cue);
      cue.nonTranslatable = isNonTranslatableCue(cue);
      cue.sourceHash = hashCueSource(cue);
      cues.push(cue);
    }
  }

  return {
    format,
    scriptInfo,
    stylesHeader,
    styles,
    eventsHeader,
    cues,
    extraSections,
  };
}

function htmlToAssTags(text: string): string {
  return text
    .replace(/<i>/gi, '{\\i1}')
    .replace(/<\/i>/gi, '{\\i0}')
    .replace(/<b>/gi, '{\\b1}')
    .replace(/<\/b>/gi, '{\\b0}')
    .replace(/<u>/gi, '{\\u1}')
    .replace(/<\/u>/gi, '{\\u0}')
    .replace(/<[^>]+>/g, '')
    .replace(/\r?\n/g, '\\N')
    .trim();
}

export function parseSrtOrVttDocument(
  rawContent: string,
  format: 'srt' | 'vtt',
): SubtitleDocument {
  const clean = rawContent.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const blocks = clean.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];
  let nextCueId = 1;

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    if (lines.length === 0) continue;
    if (format === 'vtt' && (/^WEBVTT/i.test(lines[0]) || /^NOTE\b/i.test(lines[0]))) {
      continue;
    }

    let timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx === -1) continue;

    const timeLine = lines[timeLineIdx];
    const [rawStart, rawEndRest] = timeLine.split('-->');
    const rawEnd = rawEndRest.trim().split(/\s+/)[0];
    const startMs = parseSrtTimestamp(rawStart);
    const endMs = parseSrtTimestamp(rawEnd);
    const rawText = htmlToAssTags(lines.slice(timeLineIdx + 1).join('\n'));

    const cue: SubtitleCue = {
      id: nextCueId++,
      kind: 'Dialogue',
      layer: 0,
      startMs,
      endMs,
      style: 'Default',
      actor: '',
      marginL: 0,
      marginR: 0,
      marginV: 0,
      effect: '',
      rawText,
    };
    cue.isSign = isSignCue(cue);
    cue.nonTranslatable = isNonTranslatableCue(cue);
    cue.sourceHash = hashCueSource(cue);
    cues.push(cue);
  }

  return {
    format,
    scriptInfo: {
      Title: 'Translated Anime Subtitle',
      ScriptType: 'v4.00+',
      WrapStyle: '0',
      ScaledBorderAndShadow: 'yes',
      PlayResX: '1920',
      PlayResY: '1080',
    },
    stylesHeader: [...DEFAULT_STYLES_HEADER],
    styles: {},
    eventsHeader: [...DEFAULT_EVENTS_HEADER],
    cues,
    extraSections: [],
  };
}

export function parseSubtitleContent(rawContent: string, fileName?: string): SubtitleDocument {
  const format = detectSubtitleFormat(rawContent, fileName);
  if (format === 'ass' || format === 'ssa') {
    return parseAssDocument(rawContent, format);
  }
  return parseSrtOrVttDocument(rawContent, format);
}

export function serializeAssDocument(
  doc: SubtitleDocument,
  options: { useTranslated?: boolean; includeCommentLines?: boolean } = {},
): string {
  const useTranslated = options.useTranslated ?? true;
  const includeComments = options.includeCommentLines ?? true;

  const lines: string[] = ['[Script Info]'];
  for (const [k, v] of Object.entries(doc.scriptInfo)) {
    lines.push(`${k}: ${v}`);
  }
  lines.push('');

  lines.push('[V4+ Styles]');
  lines.push(`Format: ${doc.stylesHeader.join(', ')}`);
  for (const fields of Object.values(doc.styles)) {
    lines.push(`Style: ${fields.join(',')}`);
  }
  lines.push('');

  for (const extra of doc.extraSections) {
    lines.push(`[${extra.name}]`);
    lines.push(...extra.lines);
    lines.push('');
  }

  lines.push('[Events]');
  lines.push(`Format: ${doc.eventsHeader.join(', ')}`);

  for (const cue of doc.cues) {
    if (cue.kind === 'Comment' && !includeComments) continue;
    const text =
      useTranslated && cue.translatedText && !cue.nonTranslatable
        ? cue.translatedText
        : cue.rawText;

    const fieldMap: Record<string, string> = {
      layer: String(cue.layer),
      start: formatAssTimestamp(cue.startMs),
      end: formatAssTimestamp(cue.endMs),
      style: cue.style,
      name: cue.actor,
      marginl: String(cue.marginL),
      marginr: String(cue.marginR),
      marginv: String(cue.marginV),
      effect: cue.effect,
      text,
    };

    const ordered = doc.eventsHeader.map((col) => fieldMap[col.toLowerCase()] ?? '');
    lines.push(`${cue.kind}: ${ordered.join(',')}`);
  }

  return `${lines.join('\n')}\n`;
}

export function serializeSrtDocument(
  doc: SubtitleDocument,
  options: { useTranslated?: boolean } = {},
): string {
  const useTranslated = options.useTranslated ?? true;
  const blocks: string[] = [];
  let index = 1;

  for (const cue of doc.cues) {
    if (cue.kind === 'Comment') continue;
    const chosen =
      useTranslated && cue.translatedText && !cue.nonTranslatable
        ? cue.translatedText
        : cue.rawText;
    const cleanText = stripBidiControls(chosen)
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\N/g, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\\h/g, ' ')
      .trim();
    if (!cleanText) continue;

    blocks.push(
      `${index++}\n${formatSrtTimestamp(cue.startMs)} --> ${formatSrtTimestamp(cue.endMs)}\n${cleanText}`,
    );
  }

  return `\uFEFF${blocks.join('\n\n')}\n`;
}
