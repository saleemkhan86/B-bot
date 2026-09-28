/**
 * Optional embedding provider — fully disabled unless explicitly configured.
 *
 * Groq does NOT offer an embeddings endpoint, so no default provider is
 * assumed. To enable vector search, point these env vars at any service that
 * exposes an OpenAI-style /embeddings route (e.g. a local Ollama:
 * EMBEDDING_BASE_URL=http://127.0.0.1:11434/v1, EMBEDDING_MODEL=nomic-embed-text,
 * EMBEDDING_API_KEY can be any non-empty string):
 *   EMBEDDING_API_KEY   — required; without it vector search stays off
 *   EMBEDDING_BASE_URL  — required; no default
 *   EMBEDDING_MODEL     — required
 *   EMBEDDING_DIMS      — optional output dimension override (website_data.embedding is vector(1536))
 *
 * When unconfigured every call returns null and the pipeline runs FTS-only
 * (match_documents_fts) — the current, fully working production behavior.
 */

const MAX_INPUT_CHARS = 30_000;
const BATCH_SIZE = 64;
const MAX_RETRIES = 2;
const REQUEST_TIMEOUT_MS = 30_000;

interface ProviderConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  dims?: number;
}

let cachedConfig: ProviderConfig | null | undefined;

function getProviderConfig(): ProviderConfig | null {
  if (cachedConfig !== undefined) return cachedConfig;

  const apiKey = process.env.EMBEDDING_API_KEY?.trim() || '';
  const baseUrl = process.env.EMBEDDING_BASE_URL?.trim() || '';
  const model = process.env.EMBEDDING_MODEL?.trim() || '';
  if (!apiKey || !baseUrl || !model) {
    cachedConfig = null;
    return null;
  }

  cachedConfig = {
    apiKey,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    model,
    dims: process.env.EMBEDDING_DIMS ? parseInt(process.env.EMBEDDING_DIMS, 10) : undefined,
  };
  return cachedConfig;
}

export function isEmbeddingProviderConfigured(): boolean {
  return getProviderConfig() !== null;
}

function truncate(text: string): string {
  return text.length > MAX_INPUT_CHARS ? text.slice(0, MAX_INPUT_CHARS) : text;
}

async function embedBatch(texts: string[]): Promise<(number[] | null)[]> {
  const config = getProviderConfig();
  if (!config) return texts.map(() => null);

  const body: Record<string, unknown> = {
    model: config.model,
    input: texts.map(truncate),
  };
  if (config.dims && Number.isFinite(config.dims)) {
    body.dimensions = config.dims;
  }

  let lastError: unknown = null;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(`${config.baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`Embedding provider HTTP ${res.status}`);
        await new Promise((r) => setTimeout(r, 750 * (attempt + 1)));
        continue;
      }

      if (!res.ok) {
        console.warn(`[Embeddings] provider HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
        return texts.map(() => null);
      }

      const json = await res.json();
      const data = json?.data as { index: number; embedding: number[] }[] | undefined;
      if (!Array.isArray(data)) {
        console.warn('[Embeddings] provider returned no data array');
        return texts.map(() => null);
      }

      const byIndex = new Map<number, number[]>();
      for (const item of data) {
        if (item && Array.isArray(item.embedding)) byIndex.set(item.index, item.embedding);
      }
      return texts.map((_, i) => byIndex.get(i) ?? null);
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 750 * (attempt + 1)));
    }
  }

  console.warn('[Embeddings] batch failed after retries:', lastError);
  return texts.map(() => null);
}

export async function generateEmbedding(text: string): Promise<number[] | null> {
  if (!text.trim()) return null;
  const results = await embedBatch([text]);
  return results[0] ?? null;
}

export async function generateBatchEmbeddings(texts: string[]): Promise<(number[] | null)[]> {
  if (texts.length === 0) return [];

  const results: (number[] | null)[] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    const embedded = await embedBatch(batch);
    results.push(...embedded);
  }
  return results;
}
