import type { GlossaryEntry, QAIssue } from '../types.ts';

export const GLOSSARY_SYSTEM_PROMPT = `You are a veteran anime localization lead translating subtitles into natural, idiomatic Persian (Farsi).
Analyze the provided series title, speaker names, and sample subtitle lines.
Extract key proper nouns, character names, abilities/Stand names, locations, factions, and recurring terminology that MUST stay consistent across the episode.
Rules:
1. Return strictly valid JSON matching: { "terms": [{ "sourceTerm": string, "targetTerm": string, "category": "character"|"ability"|"location"|"terminology"|"honorific"|"other", "notes": string }] }.
2. Transliterate Western/Japanese character names accurately into standard Persian script (e.g., Johnny -> جانی, Gyro -> جایرو) with zero half-space errors.
3. For abilities/titles, choose crisp Persian equivalents or well-known localized transliterations.
4. Keep between 3 and 30 high-value terms. Do not include generic everyday English words.`;

export function buildGlossaryUserPrompt(params: {
  seriesKey: string;
  title: string;
  actors: string[];
  sampleLines: Array<{ actor: string; text: string }>;
  existingLocked: GlossaryEntry[];
}): string {
  return JSON.stringify(
    {
      task: 'extract_glossary',
      seriesKey: params.seriesKey,
      title: params.title,
      actors: params.actors,
      existingLockedTerms: params.existingLocked.map((g) => ({
        sourceTerm: g.sourceTerm,
        targetTerm: g.targetTerm,
        category: g.category,
      })),
      sampleLines: params.sampleLines,
    },
    null,
    2,
  );
}

export const TRANSLATION_SYSTEM_PROMPT = `You are an elite anime subtitle translator translating English/Japanese-origin anime scripts into natural, vivid, idiomatic Persian (Farsi) for SoftSub viewing.

CRITICAL TECHNICAL RULES:
1. Return strictly valid JSON: { "translations": [{ "id": number, "text": string }] }.
2. You MUST return one entry for EVERY item id in "items", in the exact order, with NO dropped or merged IDs.
3. Preserve ALL placeholder tokens like ⟦TAG_0⟧, ⟦TAG_1⟧, ⟦BR⟧, ⟦br⟧, ⟦H⟧ accurately! Never drop, rename, or invent ⟦TAG_*⟧ tokens.
4. Use the Glossary strictly so character names, abilities, and locations stay 100% consistent.
5. Respect the speaker ("actor") and tone ("toneGuide"): match colloquial vs formal vs dramatic speech naturally in Persian (avoid stiff machine-translated prose like "من می‌روم به آنجا الآن").
6. For cues marked "isSign": true, produce concise, punchy Persian suitable for on-screen signs/captions, keeping any leading positioning tags intact.
7. Use standard Persian script (ی and ک instead of Arabic ي and ك, proper half-space ZWNJ like می‌خواهم, خانه‌اش, and Persian punctuation ؟ ،).
8. Do NOT output trailing explanations or markdown — JSON only.`;

export function buildBatchTranslationUserPrompt(params: {
  title: string;
  toneGuide?: string;
  glossary: GlossaryEntry[];
  previousContext: Array<{ id: number; actor: string; source: string; persian: string }>;
  nextContext: Array<{ id: number; actor: string; source: string }>;
  items: Array<{ id: number; actor: string; isSign: boolean; text: string }>;
}): string {
  return JSON.stringify({
    task: 'translate_batch',
    title: params.title,
    toneGuide:
      params.toneGuide ||
      'Natural cinematic Persian matching anime dialogue register; colloquial where spoken, literary where narrated.',
    glossary: params.glossary.map((g) => ({
      source: g.sourceTerm,
      target: g.targetTerm,
      category: g.category,
    })),
    previousContext: params.previousContext,
    items: params.items,
    nextContext: params.nextContext,
  });
}

export const REPAIR_SYSTEM_PROMPT = `You are a senior Persian anime subtitle QA editor.
You are given specific subtitle cues that failed automated quality checks (missing ASS ⟦TAG_n⟧ tokens, untranslated English leakage, or formatting errors).
Fix ONLY the reported problems while preserving natural Persian meaning and keeping every ⟦TAG_n⟧ token intact.
Return strictly valid JSON: { "translations": [{ "id": number, "text": string }] }.`;

export function buildRepairUserPrompt(params: {
  title: string;
  glossary: GlossaryEntry[];
  failingItems: Array<{
    id: number;
    actor: string;
    isSign: boolean;
    sourceText: string;
    currentTranslation: string;
    issues: QAIssue[];
  }>;
}): string {
  return JSON.stringify({
    task: 'repair_cues',
    title: params.title,
    glossary: params.glossary.map((g) => ({
      source: g.sourceTerm,
      target: g.targetTerm,
    })),
    failingItems: params.failingItems,
  });
}
