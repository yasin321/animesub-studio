import type { BidiMode } from '../types.ts';

const PERSIAN_SCRIPT_RE = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
const BIDI_CONTROL_CHARS_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/g;

export function stripBidiControls(text: string): string {
  return text.replace(BIDI_CONTROL_CHARS_RE, '');
}

export function normalizePersianText(input: string): string {
  let out = stripBidiControls(input);

  // Convert Arabic Kaf & Yeh to standard Persian
  out = out.replace(/\u064A/g, '\u06CC'); // ي -> ی
  out = out.replace(/\u0649/g, '\u06CC'); // ى -> ی
  out = out.replace(/\u0643/g, '\u06A9'); // ك -> ک
  out = out.replace(/\u06C0/g, '\u0647\u0654'); // ۀ -> هٔ

  // Normalize quotes & ellipses cleanly while keeping ASS tags untouched
  const parts = out.split(/(\{[^}]*\})/g);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || (part.startsWith('{') && part.endsWith('}'))) continue;

    let clean = part
      .replace(/[ \t]+/g, ' ')
      // Normalize ASCII question mark / comma when preceded by Persian script (even with stray space)
      .replace(/([\u0600-\u06FF]) *\?/g, '$1؟')
      .replace(/([\u0600-\u06FF]) *,/g, '$1،')
      // Remove stray spaces before Persian/standard punctuation
      .replace(/ +([،؛؟?!.,:…»)])/g, '$1')
      // Remove stray space right after opening brackets/quotes
      .replace(/([«(]) +/g, '$1');

    // Keep ZWNJ clean (collapse accidental double ZWNJ)
    clean = clean.replace(/\u200C{2,}/g, '\u200C');
    parts[i] = clean;
  }

  return parts.join('').trim();
}

export function wrapPersianSubtitleLines(rawText: string, maxCharsPerLine = 42): string {
  const normalized = rawText.trim();
  if (!normalized || normalized.includes('\\N') || normalized.includes('\n')) {
    return normalized;
  }

  const visible = normalized.replace(/\{[^}]*\}/g, '');
  if (visible.length <= maxCharsPerLine) {
    return normalized;
  }

  // Do not wrap lines containing positioned/typeset tags
  if (/\{[^}]*\\(?:pos|move|org|clip)\b[^}]*\}/i.test(normalized)) {
    return normalized;
  }

  // Split only at spaces outside {...} tags
  const tokens: Array<{ text: string; isSpace: boolean }> = [];
  let current = '';
  let inTag = false;
  for (const ch of normalized) {
    if (ch === '{') inTag = true;
    if (ch === '}') inTag = false;
    if (!inTag && ch === ' ') {
      if (current) tokens.push({ text: current, isSpace: false });
      tokens.push({ text: ' ', isSpace: true });
      current = '';
    } else {
      current += ch;
    }
  }
  if (current) tokens.push({ text: current, isSpace: false });

  const words = tokens.filter((t) => !t.isSpace).map((t) => t.text);
  if (words.length < 4) return normalized;

  const visibleLen = (s: string) => s.replace(/\{[^}]*\}/g, '').length;
  const totalVis = words.reduce((acc, w) => acc + visibleLen(w), 0) + words.length - 1;
  const targetHalf = Math.ceil(totalVis / 2);

  let bestIdx = -1;
  let bestDiff = Infinity;
  let running = 0;

  for (let i = 0; i < words.length - 1; i++) {
    running += visibleLen(words[i]) + (i > 0 ? 1 : 0);
    const diff = Math.abs(running - targetHalf);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }

  if (bestIdx <= 0) return normalized;
  const line1 = words.slice(0, bestIdx + 1).join(' ');
  const line2 = words.slice(bestIdx + 1).join(' ');
  return `${line1}\\N${line2}`;
}

export function applyBidiToLine(line: string, mode: BidiMode): string {
  if (mode === 'none' || !PERSIAN_SCRIPT_RE.test(line)) {
    return line;
  }

  // Extract leading and trailing pure ASS tag blocks so directional markers wrap visible text, not {\pos(...)}
  const leadMatch = /^((?:\{[^}]*\})+)(.*)$/.exec(line);
  const leadingTags = leadMatch ? leadMatch[1] : '';
  const afterLead = leadMatch ? leadMatch[2] : line;

  const trailMatch = /^(.*?)((?:\{[^}]*\})+)$/.exec(afterLead);
  const core = trailMatch ? trailMatch[1] : afterLead;
  const trailingTags = trailMatch ? trailMatch[2] : '';

  if (!core.trim()) return line;
  const cleanCore = stripBidiControls(core);

  if (mode === 'isolate') {
    return `${leadingTags}\u2067${cleanCore}\u2069${trailingTags}`;
  }
  // 'rle' (U+202B ... U+202C) is most compatible with VSFilter/DirectVobSub & libass
  return `${leadingTags}\u202B${cleanCore}\u202C${trailingTags}`;
}

export function formatPersianAssLine(rawText: string, mode: BidiMode, maxCharsPerLine = 42): string {
  const normalized = normalizePersianText(rawText);
  const wrapped = wrapPersianSubtitleLines(normalized, maxCharsPerLine);
  return wrapped
    .split('\\N')
    .map((line) => applyBidiToLine(line, mode))
    .join('\\N');
}
