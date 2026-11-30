import type { AppConfig, LLMProviderName } from '../types.ts';
import { withRetry } from '../utils/retry.ts';

export interface LLMGenerateOptions {
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface LLMProvider {
  readonly name: LLMProviderName;
  readonly model: string;
  generateJson<T>(
    systemPrompt: string,
    userPrompt: string,
    options?: LLMGenerateOptions,
  ): Promise<T>;
}

export function extractJsonFromText<T>(rawText: string): T {
  let cleaned = rawText.trim();
  // Remove markdown fenced code blocks if present
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Try extracting the outermost JSON object or array
    const objStart = cleaned.indexOf('{');
    const arrStart = cleaned.indexOf('[');
    const start =
      objStart === -1
        ? arrStart
        : arrStart === -1
          ? objStart
          : Math.min(objStart, arrStart);
    if (start === -1) {
      throw new Error(`LLM response did not contain valid JSON: ${cleaned.slice(0, 200)}`);
    }
    const openChar = cleaned[start];
    const closeChar = openChar === '{' ? '}' : ']';
    const end = cleaned.lastIndexOf(closeChar);
    if (end <= start) {
      throw new Error(`LLM response contained truncated JSON: ${cleaned.slice(0, 200)}`);
    }
    return JSON.parse(cleaned.slice(start, end + 1)) as T;
  }
}

class GeminiProvider implements LLMProvider {
  public readonly name = 'gemini' as const;
  public readonly model: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;

  constructor(apiKey: string, model: string, fetchFn: typeof fetch = globalThis.fetch) {
    this.apiKey = apiKey;
    this.model = model;
    this.fetchFn = fetchFn;
  }

  public async generateJson<T>(
    systemPrompt: string,
    userPrompt: string,
    options: LLMGenerateOptions = {},
  ): Promise<T> {
    if (!this.apiKey) throw new Error('GEMINI_API_KEY is not configured');

    return withRetry(async () => {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: {
            temperature: options.temperature ?? 0.25,
            responseMimeType: 'application/json',
          },
        }),
        signal: options.signal ?? AbortSignal.timeout(90_000),
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Gemini API HTTP ${res.status}: ${errText.slice(0, 300)}`);
      }
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) throw new Error('Gemini API returned empty content');
      return extractJsonFromText<T>(text);
    });
  }
}

class OpenAICompatibleProvider implements LLMProvider {
  public readonly name = 'openai' as const;
  public readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(
    apiKey: string,
    baseUrl: string,
    model: string,
    fetchFn: typeof fetch = globalThis.fetch,
  ) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.model = model;
    this.fetchFn = fetchFn;
  }

  public async generateJson<T>(
    systemPrompt: string,
    userPrompt: string,
    options: LLMGenerateOptions = {},
  ): Promise<T> {
    if (!this.apiKey) throw new Error('OPENAI_API_KEY is not configured');

    return withRetry(async () => {
      const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          temperature: options.temperature ?? 0.25,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
        signal: options.signal ?? AbortSignal.timeout(90_000),
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`OpenAI-compatible API HTTP ${res.status}: ${errText.slice(0, 300)}`);
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = data.choices?.[0]?.message?.content;
      if (!text) throw new Error('OpenAI-compatible API returned empty content');
      return extractJsonFromText<T>(text);
    });
  }
}

class AnthropicProvider implements LLMProvider {
  public readonly name = 'anthropic' as const;
  public readonly model: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;

  constructor(apiKey: string, model: string, fetchFn: typeof fetch = globalThis.fetch) {
    this.apiKey = apiKey;
    this.model = model;
    this.fetchFn = fetchFn;
  }

  public async generateJson<T>(
    systemPrompt: string,
    userPrompt: string,
    options: LLMGenerateOptions = {},
  ): Promise<T> {
    if (!this.apiKey) throw new Error('ANTHROPIC_API_KEY is not configured');

    return withRetry(async () => {
      const res = await this.fetchFn('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: options.maxTokens ?? 4096,
          temperature: options.temperature ?? 0.25,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        }),
        signal: options.signal ?? AbortSignal.timeout(90_000),
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Anthropic API HTTP ${res.status}: ${errText.slice(0, 300)}`);
      }
      const data = (await res.json()) as {
        content?: Array<{ type: string; text?: string }>;
      };
      const text = data.content?.find((c) => c.type === 'text')?.text;
      if (!text) throw new Error('Anthropic API returned empty content');
      return extractJsonFromText<T>(text);
    });
  }
}

class OllamaProvider implements LLMProvider {
  public readonly name = 'ollama' as const;
  public readonly model: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(baseUrl: string, model: string, fetchFn: typeof fetch = globalThis.fetch) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.model = model;
    this.fetchFn = fetchFn;
  }

  public async generateJson<T>(
    systemPrompt: string,
    userPrompt: string,
    options: LLMGenerateOptions = {},
  ): Promise<T> {
    return withRetry(async () => {
      const res = await this.fetchFn(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          format: 'json',
          stream: false,
          options: { temperature: options.temperature ?? 0.25 },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
        signal: options.signal ?? AbortSignal.timeout(120_000),
      });
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Ollama API HTTP ${res.status}: ${errText.slice(0, 300)}`);
      }
      const data = (await res.json()) as { message?: { content?: string } };
      const text = data.message?.content;
      if (!text) throw new Error('Ollama returned empty content');
      return extractJsonFromText<T>(text);
    });
  }
}

export class MockLLMProvider implements LLMProvider {
  public readonly name = 'mock' as const;
  public readonly model = 'mock-persian-translator-v1';
  private readonly failOnceCueIds = new Set<number>();

  constructor(options: { simulateRepairForCueIds?: number[] } = {}) {
    for (const id of options.simulateRepairForCueIds ?? []) {
      this.failOnceCueIds.add(id);
    }
  }

  public async generateJson<T>(_systemPrompt: string, userPrompt: string): Promise<T> {
    const parsed = JSON.parse(userPrompt) as {
      task?: string;
      items?: Array<{ id: number; text: string; isSign?: boolean }>;
      failingItems?: Array<{ id: number; sourceText: string }>;
    };

    if (parsed.task === 'extract_glossary') {
      return {
        terms: [
          {
            sourceTerm: 'Johnny Joestar',
            targetTerm: 'جانی جوستار',
            category: 'character',
            notes: 'Main protagonist',
          },
          {
            sourceTerm: 'Gyro Zeppeli',
            targetTerm: 'جایرو زپلی',
            category: 'character',
            notes: 'Deuteragonist',
          },
        ],
      } as T;
    }

    if (parsed.task === 'repair_cues' && Array.isArray(parsed.failingItems)) {
      return {
        translations: parsed.failingItems.map((item) => ({
          id: item.id,
          text: translateMockLine(item.sourceText),
        })),
      } as T;
    }

    if (Array.isArray(parsed.items)) {
      return {
        translations: parsed.items.map((item) => {
          if (this.failOnceCueIds.has(item.id)) {
            this.failOnceCueIds.delete(item.id);
            // Intentionally drop tags once to exercise QA Repair loop
            return {
              id: item.id,
              text: 'متن آزمایشی بدون تگ برای تست تعمیر',
            };
          }
          return {
            id: item.id,
            text: translateMockLine(item.text),
          };
        }),
      } as T;
    }

    throw new Error('MockLLMProvider received unrecognized prompt payload');
  }
}

function translateMockLine(maskedText: string): string {
  const leadMatch = /^((?:⟦TAG_\d+⟧)+)\s*(.*)$/.exec(maskedText);
  const leading = leadMatch ? leadMatch[1] : '';
  const afterLead = leadMatch ? leadMatch[2] : maskedText;

  const trailMatch = /^(.*?)((?:⟦TAG_\d+⟧)+)$/.exec(afterLead);
  const middle = trailMatch ? trailMatch[1] : afterLead;
  const trailing = trailMatch ? trailMatch[2] : '';

  const extraTags = (middle.match(/⟦TAG_\d+⟧/g) ?? []).join('');
  const cleanBody = middle.replace(/⟦(?:TAG_\d+|BR|br|H)⟧/g, ' ').replace(/\s+/g, ' ').trim();
  const dict: Record<string, string> = {
    "Let's go, Gyro!": 'بزن بریم، جایرو!',
    'Steel Ball Run': 'مسابقه گوی فولادی',
  };
  const persianBody = dict[cleanBody] ?? `ترجمه آزمایشی فارسی (${cleanBody.length} حرف)`;
  return `${leading}${extraTags}${persianBody}${trailing}`;
}

export function createLLMProvider(
  config: AppConfig,
  fetchFn: typeof fetch = globalThis.fetch,
): LLMProvider {
  switch (config.llmProvider) {
    case 'gemini':
      return new GeminiProvider(config.geminiApiKey, config.llmModel, fetchFn);
    case 'openai':
      return new OpenAICompatibleProvider(
        config.openaiApiKey,
        config.openaiBaseUrl,
        config.llmModel,
        fetchFn,
      );
    case 'anthropic':
      return new AnthropicProvider(config.anthropicApiKey, config.llmModel, fetchFn);
    case 'ollama':
      return new OllamaProvider(config.ollamaBaseUrl, config.llmModel, fetchFn);
    case 'mock':
      return new MockLLMProvider();
    default:
      throw new Error(`Unsupported LLM provider: ${String(config.llmProvider)}`);
  }
}
