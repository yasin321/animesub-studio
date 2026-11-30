import assert from 'node:assert/strict';
import test from 'node:test';
import { applyPersianAssStyling } from '../src/subtitle/ass-styler.ts';
import { formatPersianAssLine, normalizePersianText } from '../src/subtitle/bidi.ts';
import {
  parseSubtitleContent,
  serializeAssDocument,
  serializeSrtDocument,
} from '../src/subtitle/parser.ts';
import { auditSubtitleDocument } from '../src/subtitle/qa.ts';
import { maskSubtitleText, unmaskSubtitleText } from '../src/subtitle/tags.ts';

const SAMPLE_ASS = `[Script Info]
Title: Sample Anime Ep 07
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,52,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,2,30,30,30,1
Style: Signs,Impact,60,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,2,0,8,20,20,20,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:04.20,Default,Johnny,0,0,0,,{\\i1}Wait!{\\i0} Look at the steel ball, Gyro!
Dialogue: 0,0:00:05.00,0:00:08.00,Signs,,0,0,0,,{\\pos(960,180)}STAGE 4: FINISH LINE
Dialogue: 0,0:00:09.00,0:00:11.00,Signs,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100 0 100{\\p0}
Comment: 0,0:00:12.00,0:00:13.00,Default,,0,0,0,,TL Note: keep untouched
`;

test('ASS parser preserves styles, actors, signs, drawings, and comments', () => {
  const doc = parseSubtitleContent(SAMPLE_ASS, 'sample.ass');
  assert.equal(doc.format, 'ass');
  assert.equal(doc.cues.length, 4);
  assert.equal(doc.cues[0].actor, 'Johnny');
  assert.equal(doc.cues[0].nonTranslatable, false);
  assert.equal(doc.cues[1].isSign, true);
  assert.equal(doc.cues[1].nonTranslatable, false);
  assert.equal(doc.cues[2].nonTranslatable, true); // drawing
  assert.equal(doc.cues[3].nonTranslatable, true); // comment
});

test('maskSubtitleText & unmaskSubtitleText preserve ASS override tags faithfully', () => {
  const raw = '{\\i1}Hello,{\\i0}\\N{\\pos(100,200)}World!';
  const masked = maskSubtitleText(raw);
  assert.equal(masked.tokens.length, 3);
  assert.ok(masked.maskedText.includes('⟦TAG_0⟧'));
  assert.ok(masked.maskedText.includes('⟦BR⟧'));

  const translated = masked.maskedText
    .replace('Hello,', 'سلام،')
    .replace('World!', 'دنیا!');
  const restored = unmaskSubtitleText(translated, masked.tokens);
  assert.equal(restored, '{\\i1}سلام،{\\i0}\\N{\\pos(100,200)}دنیا!');
});

test('Persian normalization and BiDi wrapping protect ASS override tags and handle RTL', () => {
  const norm = normalizePersianText('مي\u200Cخواهم به كتابخانه بروم ?');
  assert.equal(norm, 'می\u200Cخواهم به کتابخانه بروم؟');

  const line = formatPersianAssLine('{\\pos(960,180)}مرحله ۴: خط پایان!', 'rle');
  assert.ok(line.startsWith('{\\pos(960,180)}\u202B'));
  assert.ok(line.endsWith('\u202C'));
});

test('QA audit catches missing tags and untranslated Latin leakage', () => {
  const doc = parseSubtitleContent(SAMPLE_ASS, 'sample.ass');
  doc.cues[0].translatedText = 'صبر کن! بدون تگ ایتالیک'; // missing {\i1} {\i0}
  doc.cues[1].translatedText = '{\\pos(960,180)}STAGE 4: FINISH LINE'; // untranslated English

  const audit = auditSubtitleDocument(doc.cues);
  assert.equal(audit.errors, 2);
  assert.deepEqual(audit.failingCueIds, [1, 2]);
  assert.equal(doc.cues[0].qaIssues?.[0].code, 'TAG_MISMATCH');
  assert.equal(doc.cues[1].qaIssues?.[0].code, 'UNTRANSLATED_LATIN');
});

test('ASS Persian styling and SRT/ASS serialization round-trip cleanly', () => {
  const doc = parseSubtitleContent(SAMPLE_ASS, 'sample.ass');
  doc.cues[0].translatedText = formatPersianAssLine('{\\i1}صبر کن!{\\i0} به گوی فولادی نگاه کن، جایرو!', 'rle');
  doc.cues[1].translatedText = formatPersianAssLine('{\\pos(960,180)}مرحله ۴: خط پایان', 'rle');

  const styled = applyPersianAssStyling(doc, { fontName: 'Vazirmatn', fontSize: 56 });
  const assOut = serializeAssDocument(styled, { useTranslated: true });
  const srtOut = serializeSrtDocument(styled, { useTranslated: true });

  assert.ok(assOut.includes('Style: Default,Vazirmatn,56,'));
  assert.ok(assOut.includes('Style: Signs,Impact,60,')); // preserves sign font
  assert.ok(srtOut.includes('صبر کن! به گوی فولادی نگاه کن، جایرو!'));
  assert.ok(!srtOut.includes('{\\pos')); // SRT strips ASS override tags
});
