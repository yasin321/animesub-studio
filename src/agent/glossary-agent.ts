import crypto from 'node:crypto';
import { buildGlossaryUserPrompt, GLOSSARY_SYSTEM_PROMPT } from '../llm/prompts.ts';
import { stripAssTags } from '../subtitle/tags.ts';
import type { GlossaryCategory, GlossaryEntry, SubtitleDocument } from '../types.ts';
import type { AgentContext } from './base.ts';

export interface GlossaryResult {
  entries: GlossaryEntry[];
  glossaryHash: string;
}

function sampleRepresentativeLines(
  doc: SubtitleDocument,
  maxLines = 80,
): Array<{ actor: string; text: string }> {
  const translatable = doc.cues.filter((c) => !c.nonTranslatable);
  if (translatable.length <= maxLines) {
    return translatable.map((c) => ({
      actor: c.actor,
      text: stripAssTags(c.rawText),
    }));
  }

  const step = translatable.length / maxLines;
  const sampled: Array<{ actor: string; text: string }> = [];
  for (let i = 0; i < maxLines; i++) {
    const cue = translatable[Math.min(translatable.length - 1, Math.floor(i * step))];
    sampled.push({
      actor: cue.actor,
      text: stripAssTags(cue.rawText),
    });
  }
  return sampled;
}

export function hashGlossary(entries: GlossaryEntry[]): string {
  const normalized = entries
    .map((e) => `${e.sourceTerm}=>${e.targetTerm}`)
    .sort();
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16);
}

const VALID_CATEGORIES = new Set<GlossaryCategory>([
  'character',
  'ability',
  'location',
  'terminology',
  'honorific',
  'other',
]);

export async function runGlossaryAgent(
  ctx: AgentContext,
  seriesKey: string,
  title: string,
  doc: SubtitleDocument,
): Promise<GlossaryResult> {
  ctx.checkCancelled();
  ctx.updateJob({ status: 'glossary', progress: 50 });

  const existing = ctx.store.getGlossary(seriesKey);
  const locked = existing.filter((e) => e.locked);
  const actors = [
    ...new Set(
      doc.cues
        .map((c) => c.actor.trim())
        .filter((a) => a.length > 0 && !/^(sign|signs|sfx|fx)$/i.test(a)),
    ),
  ];

  const sampleLines = sampleRepresentativeLines(doc, 80);
  ctx.emit(
    'GlossaryAgent',
    'info',
    'glossary',
    `Analyzing ${sampleLines.length} sample lines and ${actors.length} speaker(s) for terminology consistency`,
  );

  let merged = existing;
  if (sampleLines.length > 0) {
    const userPrompt = buildGlossaryUserPrompt({
      seriesKey,
      title,
      actors,
      sampleLines,
      existingLocked: locked,
    });

    const response = await ctx.llm.generateJson<{
      terms?: Array<{
        sourceTerm?: string;
        targetTerm?: string;
        category?: string;
        notes?: string;
      }>;
    }>(GLOSSARY_SYSTEM_PROMPT, userPrompt, { temperature: 0.2, signal: ctx.signal });

    const extracted: GlossaryEntry[] = (response.terms ?? [])
      .filter((t) => t.sourceTerm?.trim() && t.targetTerm?.trim())
      .map((t) => ({
        seriesKey,
        sourceTerm: String(t.sourceTerm).trim(),
        targetTerm: String(t.targetTerm).trim(),
        category: VALID_CATEGORIES.has(t.category as GlossaryCategory)
          ? (t.category as GlossaryCategory)
          : 'other',
        notes: t.notes ? String(t.notes).trim() : undefined,
        locked: false,
      }));

    if (extracted.length > 0) {
      merged = ctx.store.upsertGlossaryEntries(extracted);
    }
  }

  ctx.emit(
    'GlossaryAgent',
    'success',
    'glossary',
    `Glossary ready with ${merged.length} term(s) (${locked.length} user-locked)`,
    { count: merged.length },
  );

  return {
    entries: merged,
    glossaryHash: hashGlossary(merged),
  };
}
