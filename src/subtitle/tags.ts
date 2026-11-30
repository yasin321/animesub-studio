import type { SubtitleCue } from '../types.ts';

export interface MaskedSubtitle {
  maskedText: string;
  tokens: string[];
  plainText: string;
  hasDrawingOnly: boolean;
}

const ASS_TAG_RE = /\{[^}]*\}/g;
const LINE_BREAK_RE = /\\N/g;

export function stripAssTags(text: string): string {
  return text
    .replace(ASS_TAG_RE, '')
    .replace(/\\[Nn]/g, ' ')
    .replace(/\\h/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isDrawingOnlyText(rawText: string): boolean {
  // Check if text enters ASS drawing mode (\p1, \p2, etc.) and has no non-drawing text
  if (!/\{\s*\\[^}]*p[1-9]\d*[^}]*\}/i.test(rawText)) {
    return false;
  }
  let inDrawing = false;
  let visibleChars = '';
  const parts = rawText.split(/(\{[^}]*\})/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith('{') && part.endsWith('}')) {
      const pMatch = /\\p(\d+)/gi;
      let m: RegExpExecArray | null;
      while ((m = pMatch.exec(part)) !== null) {
        inDrawing = Number(m[1]) > 0;
      }
    } else if (!inDrawing) {
      visibleChars += part.replace(/\\[Nnh]/g, '').trim();
    }
  }
  return visibleChars.length === 0;
}

export function isSignCue(cue: Pick<SubtitleCue, 'style' | 'effect' | 'rawText'>): boolean {
  const styleLower = cue.style.toLowerCase();
  const effectLower = cue.effect.toLowerCase();
  if (
    /\b(sign|signs|title|caption|note|eyecatch|op|ed|romaji|kanji|karaoke|fx|credits|screen)\b/.test(
      `${styleLower} ${effectLower}`,
    )
  ) {
    return true;
  }
  return /\{[^}]*\\(?:pos|move|org|clip|iclip|fad|fade|fr[xyz]|fax|fay)\b[^}]*\}/i.test(
    cue.rawText,
  );
}

export function isNonTranslatableCue(cue: SubtitleCue): boolean {
  if (cue.kind === 'Comment') return true;
  if (isDrawingOnlyText(cue.rawText)) return true;
  const plain = stripAssTags(cue.rawText);
  if (!plain) return true;
  // Pure punctuation / musical symbols / numbers only
  if (/^[\s♪♫~—–\-.,!?…:;'"()[\]{}0-9/\\*]+$/.test(plain)) return true;
  return false;
}

export function maskSubtitleText(rawText: string): MaskedSubtitle {
  const hasDrawingOnly = isDrawingOnlyText(rawText);
  const tokens: string[] = [];

  let maskedText = rawText.replace(ASS_TAG_RE, (match) => {
    const idx = tokens.length;
    tokens.push(match);
    return `⟦TAG_${idx}⟧`;
  });

  maskedText = maskedText.replace(LINE_BREAK_RE, ' ⟦BR⟧ ');
  maskedText = maskedText.replace(/\\n/g, ' ⟦br⟧ ').replace(/\\h/g, ' ⟦H⟧ ');
  maskedText = maskedText.replace(/\s{2,}/g, ' ').trim();

  return {
    maskedText,
    tokens,
    plainText: stripAssTags(rawText),
    hasDrawingOnly,
  };
}

export function unmaskSubtitleText(maskedTranslated: string, tokens: string[]): string {
  let out = maskedTranslated
    .replace(/\s*⟦BR⟧\s*/g, '\\N')
    .replace(/\s*⟦br⟧\s*/g, '\\n')
    .replace(/\s*⟦H⟧\s*/g, '\\h');

  out = out.replace(/⟦TAG_(\d+)⟧/g, (_full, idxStr: string) => {
    const idx = Number(idxStr);
    return tokens[idx] ?? '';
  });

  // Clean accidental spaces around restored override tags when adjacent to original tag positions
  return out.trim();
}

export function findMissingOrExtraTags(
  maskedOriginal: string,
  maskedTranslated: string,
): { missing: string[]; extra: string[] } {
  const origTags = maskedOriginal.match(/⟦TAG_\d+⟧/g) ?? [];
  const transTags = maskedTranslated.match(/⟦TAG_\d+⟧/g) ?? [];

  const origCounts = new Map<string, number>();
  for (const t of origTags) origCounts.set(t, (origCounts.get(t) ?? 0) + 1);

  const transCounts = new Map<string, number>();
  for (const t of transTags) transCounts.set(t, (transCounts.get(t) ?? 0) + 1);

  const missing: string[] = [];
  const extra: string[] = [];

  for (const [tag, count] of origCounts) {
    const tc = transCounts.get(tag) ?? 0;
    if (tc < count) missing.push(tag);
  }
  for (const [tag, count] of transCounts) {
    const oc = origCounts.get(tag) ?? 0;
    if (count > oc) extra.push(tag);
  }
  return { missing, extra };
}
