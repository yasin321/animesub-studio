import type { QAIssue, SubtitleCue } from '../types.ts';
import { stripBidiControls } from './bidi.ts';
import { findMissingOrExtraTags, maskSubtitleText, stripAssTags } from './tags.ts';

export function validateCueTranslation(cue: SubtitleCue): QAIssue[] {
  const issues: QAIssue[] = [];

  if (cue.endMs <= cue.startMs) {
    issues.push({
      cueId: cue.id,
      code: 'BROKEN_TIMING',
      severity: 'error',
      message: `Invalid timing: startMs (${cue.startMs}) >= endMs (${cue.endMs})`,
    });
  }

  if (cue.nonTranslatable || cue.kind === 'Comment') {
    return issues;
  }

  const translated = cue.translatedText?.trim() ?? '';
  if (!translated) {
    issues.push({
      cueId: cue.id,
      code: 'EMPTY_TRANSLATION',
      severity: 'error',
      message: 'Missing Persian translation for translatable cue',
    });
    return issues;
  }

  // Check ASS tag parity
  const origMasked = maskSubtitleText(cue.rawText);
  const transMasked = maskSubtitleText(stripBidiControls(translated));
  const { missing, extra } = findMissingOrExtraTags(
    origMasked.maskedText,
    transMasked.maskedText,
  );
  if (missing.length > 0 || extra.length > 0) {
    issues.push({
      cueId: cue.id,
      code: 'TAG_MISMATCH',
      severity: 'error',
      message: `ASS override tag mismatch (missing=${missing.join(',') || 'none'}, extra=${extra.join(',') || 'none'})`,
    });
  }

  // Check untranslated English leakage
  const sourcePlain = origMasked.plainText;
  const transPlain = stripBidiControls(stripAssTags(translated));
  const sourceWords = sourcePlain.split(/\s+/).filter((w) => /[A-Za-z]{2,}/.test(w));
  const latinChars = (transPlain.match(/[A-Za-z]/g) ?? []).length;
  const persianChars = (transPlain.match(/[\u0600-\u06FF]/g) ?? []).length;

  if (sourceWords.length >= 3 && latinChars > persianChars && latinChars >= 10) {
    issues.push({
      cueId: cue.id,
      code: 'UNTRANSLATED_LATIN',
      severity: 'error',
      message: 'Output appears largely untranslated (Latin characters dominate Persian script)',
    });
  }

  // Line count & length checks for normal dialogue (not positioned signs)
  if (!cue.isSign) {
    const cleanLines = stripBidiControls(translated)
      .replace(/\{[^}]*\}/g, '')
      .split(/\\N|\n/);

    if (cleanLines.length > 2) {
      issues.push({
        cueId: cue.id,
        code: 'TOO_MANY_LINES',
        severity: 'warning',
        message: `Dialogue spans ${cleanLines.length} lines (recommended max 2)`,
      });
    }

    for (const ln of cleanLines) {
      if (ln.trim().length > 55) {
        issues.push({
          cueId: cue.id,
          code: 'LINE_TOO_LONG',
          severity: 'warning',
          message: `Line length ${ln.trim().length} exceeds 55 chars`,
        });
        break;
      }
    }

    const durationSec = Math.max(0.25, (cue.endMs - cue.startMs) / 1000);
    const cps = transPlain.length / durationSec;
    if (cue.endMs - cue.startMs >= 800 && cps > 28) {
      issues.push({
        cueId: cue.id,
        code: 'HIGH_CPS',
        severity: 'warning',
        message: `Reading speed ${cps.toFixed(1)} chars/sec exceeds 28 CPS`,
      });
    }
  }

  return issues;
}

export function auditSubtitleDocument(cues: SubtitleCue[]): {
  errors: number;
  warnings: number;
  failingCueIds: number[];
} {
  let errors = 0;
  let warnings = 0;
  const failingCueIds: number[] = [];

  for (const cue of cues) {
    const issues = validateCueTranslation(cue);
    cue.qaIssues = issues;
    let hasError = false;
    for (const issue of issues) {
      if (issue.severity === 'error') {
        errors++;
        hasError = true;
      } else {
        warnings++;
      }
    }
    if (hasError) failingCueIds.push(cue.id);
  }

  return { errors, warnings, failingCueIds };
}
