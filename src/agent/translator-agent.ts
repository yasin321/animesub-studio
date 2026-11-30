import { StudioStore } from '../db/store.ts';
import { buildBatchTranslationUserPrompt, TRANSLATION_SYSTEM_PROMPT } from '../llm/prompts.ts';
import { formatPersianAssLine } from '../subtitle/bidi.ts';
import { validateCueTranslation } from '../subtitle/qa.ts';
import { maskSubtitleText, stripAssTags, unmaskSubtitleText } from '../subtitle/tags.ts';
import type { GlossaryEntry, SubtitleCue, SubtitleDocument } from '../types.ts';
import type { AgentContext } from './base.ts';

export async function runTranslatorAgent(
  ctx: AgentContext,
  params: {
    title: string;
    toneGuide?: string;
    doc: SubtitleDocument;
    glossary: GlossaryEntry[];
    glossaryHash: string;
  },
): Promise<SubtitleDocument> {
  ctx.checkCancelled();
  ctx.updateJob({ status: 'translating', progress: 55 });

  const { doc, glossary, glossaryHash, title, toneGuide } = params;
  const translatable = doc.cues.filter((c) => !c.nonTranslatable);
  if (translatable.length === 0) {
    ctx.emit('TranslatorAgent', 'warn', 'translating', 'No translatable dialogue cues found');
    return doc;
  }

  // Restore any already-translated cues from SQLite (crash recovery) or translation cache
  const existingStored = new Map(ctx.store.getJobCues(ctx.jobId).map((c) => [c.id, c]));
  let cachedHits = 0;
  let translatedCount = 0;
  const uncached: SubtitleCue[] = [];

  for (const cue of translatable) {
    const prev = existingStored.get(cue.id);
    if (prev?.translatedText && prev.sourceHash === cue.sourceHash) {
      cue.translatedText = prev.translatedText;
      translatedCount++;
      continue;
    }

    const cacheKey = StudioStore.buildCacheKey({
      sourceText: cue.rawText,
      actor: cue.actor,
      isSign: Boolean(cue.isSign),
      glossaryHash,
      provider: ctx.llm.name,
      model: ctx.llm.model,
    });
    const cached = ctx.store.getCachedTranslation(cacheKey);
    if (cached) {
      cue.translatedText = cached;
      cachedHits++;
      translatedCount++;
    } else {
      uncached.push(cue);
    }
  }

  if (cachedHits > 0) {
    ctx.emit(
      'TranslatorAgent',
      'info',
      'translating',
      `Reused ${cachedHits} cached translation(s) from SQLite memory`,
    );
  }

  const batchSize = Math.max(1, ctx.config.batchSize);
  const contextWin = Math.max(0, ctx.config.contextWindow);
  const totalBatches = Math.ceil(uncached.length / batchSize);

  for (let b = 0; b < totalBatches; b++) {
    ctx.checkCancelled();
    const batch = uncached.slice(b * batchSize, (b + 1) * batchSize);
    const firstCueIdx = translatable.findIndex((c) => c.id === batch[0].id);
    const lastCueIdx = translatable.findIndex((c) => c.id === batch[batch.length - 1].id);

    const previousContext = translatable
      .slice(Math.max(0, firstCueIdx - contextWin), firstCueIdx)
      .filter((c) => c.translatedText)
      .map((c) => ({
        id: c.id,
        actor: c.actor,
        source: stripAssTags(c.rawText),
        persian: stripAssTags(c.translatedText ?? ''),
      }));

    const nextContext = translatable
      .slice(lastCueIdx + 1, lastCueIdx + 4)
      .map((c) => ({
        id: c.id,
        actor: c.actor,
        source: stripAssTags(c.rawText),
      }));

    const maskedByCue = new Map<number, ReturnType<typeof maskSubtitleText>>();
    const items = batch.map((cue) => {
      const masked = maskSubtitleText(cue.rawText);
      maskedByCue.set(cue.id, masked);
      return {
        id: cue.id,
        actor: cue.actor,
        isSign: Boolean(cue.isSign),
        text: masked.maskedText,
      };
    });

    ctx.emit(
      'TranslatorAgent',
      'info',
      'translating',
      `Translating batch ${b + 1}/${totalBatches} (${batch.length} cues) via ${ctx.llm.name}/${ctx.llm.model}`,
    );

    const userPrompt = buildBatchTranslationUserPrompt({
      title,
      toneGuide,
      glossary,
      previousContext,
      nextContext,
      items,
    });

    const result = await ctx.llm.generateJson<{
      translations?: Array<{ id: number; text: string }>;
    }>(TRANSLATION_SYSTEM_PROMPT, userPrompt, { temperature: 0.3, signal: ctx.signal });

    const responseMap = new Map<number, string>();
    for (const tr of result.translations ?? []) {
      if (typeof tr.id === 'number' && typeof tr.text === 'string') {
        responseMap.set(tr.id, tr.text);
      }
    }

    for (const cue of batch) {
      const rawOut = responseMap.get(cue.id);
      if (rawOut !== undefined) {
        const masked = maskedByCue.get(cue.id)!;
        const unmasked = unmaskSubtitleText(rawOut, masked.tokens);
        const formatted = formatPersianAssLine(
          unmasked,
          ctx.config.bidiMode,
          cue.isSign ? 60 : 42,
        );
        cue.translatedText = formatted;
        translatedCount++;

        const hasError = validateCueTranslation(cue).some((i) => i.severity === 'error');
        if (!hasError) {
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
            formatted,
            ctx.llm.name,
            ctx.llm.model,
          );
        }
      }
    }

    ctx.store.saveJobCues(ctx.jobId, doc.cues);
    const ratio = translatable.length > 0 ? translatedCount / translatable.length : 1;
    ctx.updateJob({
      progress: 55 + ratio * 25,
      stats: {
        totalCues: doc.cues.length,
        translatableCues: translatable.length,
        translatedCues: translatedCount,
        cachedHits,
        qaErrors: 0,
        qaWarnings: 0,
        repairPasses: 0,
      },
    });
  }

  ctx.store.saveJobCues(ctx.jobId, doc.cues);
  ctx.updateJob({
    progress: 80,
    stats: {
      totalCues: doc.cues.length,
      translatableCues: translatable.length,
      translatedCues: translatedCount,
      cachedHits,
      qaErrors: 0,
      qaWarnings: 0,
      repairPasses: 0,
    },
  });
  ctx.emit(
    'TranslatorAgent',
    'success',
    'translating',
    `Completed translation of ${translatedCount}/${translatable.length} cues (${cachedHits} from cache)`,
  );

  return doc;
}
