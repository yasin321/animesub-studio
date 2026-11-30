import { StudioStore } from '../db/store.ts';
import { buildRepairUserPrompt, REPAIR_SYSTEM_PROMPT } from '../llm/prompts.ts';
import { formatPersianAssLine, stripBidiControls } from '../subtitle/bidi.ts';
import { auditSubtitleDocument } from '../subtitle/qa.ts';
import { maskSubtitleText, unmaskSubtitleText } from '../subtitle/tags.ts';
import type { GlossaryEntry, SubtitleDocument } from '../types.ts';
import type { AgentContext } from './base.ts';

export async function runQARepairAgent(
  ctx: AgentContext,
  params: {
    title: string;
    doc: SubtitleDocument;
    glossary: GlossaryEntry[];
    glossaryHash?: string;
  },
): Promise<{ errors: number; warnings: number; repairPasses: number }> {
  ctx.checkCancelled();
  ctx.updateJob({ status: 'qa_repair', progress: 82 });

  const { doc, glossary, title, glossaryHash } = params;
  let audit = auditSubtitleDocument(doc.cues);
  let repairPasses = 0;

  ctx.emit(
    'QARepairAgent',
    audit.errors > 0 ? 'warn' : 'info',
    'qa_repair',
    `Initial QA audit: ${audit.errors} error(s), ${audit.warnings} warning(s)`,
  );

  const maxPasses = Math.max(0, ctx.config.maxRepairPasses);
  for (let pass = 1; pass <= maxPasses && audit.failingCueIds.length > 0; pass++) {
    ctx.checkCancelled();
    repairPasses = pass;

    const failingSet = new Set(audit.failingCueIds);
    const failingCues = doc.cues.filter((c) => failingSet.has(c.id));
    ctx.emit(
      'QARepairAgent',
      'info',
      'qa_repair',
      `Repair pass ${pass}/${maxPasses}: repairing ${failingCues.length} failing cue(s)`,
    );

    const chunkSize = 15;
    for (let i = 0; i < failingCues.length; i += chunkSize) {
      const chunk = failingCues.slice(i, i + chunkSize);
      const maskedByCue = new Map<number, ReturnType<typeof maskSubtitleText>>();

      const failingItems = chunk.map((cue) => {
        const maskedSource = maskSubtitleText(cue.rawText);
        maskedByCue.set(cue.id, maskedSource);
        const currentMasked = maskSubtitleText(stripBidiControls(cue.translatedText ?? '')).maskedText;
        return {
          id: cue.id,
          actor: cue.actor,
          isSign: Boolean(cue.isSign),
          sourceText: maskedSource.maskedText,
          currentTranslation: currentMasked,
          issues: cue.qaIssues ?? [],
        };
      });

      const userPrompt = buildRepairUserPrompt({
        title,
        glossary,
        failingItems,
      });

      const repaired = await ctx.llm.generateJson<{
        translations?: Array<{ id: number; text: string }>;
      }>(REPAIR_SYSTEM_PROMPT, userPrompt, { temperature: 0.15, signal: ctx.signal });

      const map = new Map<number, string>();
      for (const item of repaired.translations ?? []) {
        if (typeof item.id === 'number' && typeof item.text === 'string') {
          map.set(item.id, item.text);
        }
      }

      for (const cue of chunk) {
        const fixedRaw = map.get(cue.id);
        if (fixedRaw !== undefined) {
          const masked = maskedByCue.get(cue.id)!;
          const unmasked = unmaskSubtitleText(fixedRaw, masked.tokens);
          cue.translatedText = formatPersianAssLine(
            unmasked,
            ctx.config.bidiMode,
            cue.isSign ? 60 : 42,
          );
        }
      }
    }

    audit = auditSubtitleDocument(doc.cues);
    if (glossaryHash) {
      for (const cue of doc.cues) {
        if (
          !cue.nonTranslatable &&
          cue.translatedText &&
          !(cue.qaIssues ?? []).some((i) => i.severity === 'error')
        ) {
          const cacheKey = StudioStore.buildCacheKey({
            sourceText: cue.rawText,
            actor: cue.actor,
            isSign: Boolean(cue.isSign),
            glossaryHash,
            provider: ctx.llm.name,
            model: ctx.llm.model,
          });
          ctx.store.setCachedTranslation(
            cacheKey,
            cue.rawText,
            cue.translatedText,
            ctx.llm.name,
            ctx.llm.model,
          );
        }
      }
    }
    ctx.emit(
      'QARepairAgent',
      audit.errors === 0 ? 'success' : 'warn',
      'qa_repair',
      `After repair pass ${pass}: ${audit.errors} error(s), ${audit.warnings} warning(s)`,
    );
  }

  ctx.store.saveJobCues(ctx.jobId, doc.cues);
  const existing = ctx.store.getJob(ctx.jobId);
  if (existing) {
    ctx.updateJob({
      progress: 89,
      stats: {
        ...existing.stats,
        qaErrors: audit.errors,
        qaWarnings: audit.warnings,
        repairPasses,
      },
    });
  }

  return {
    errors: audit.errors,
    warnings: audit.warnings,
    repairPasses,
  };
}
