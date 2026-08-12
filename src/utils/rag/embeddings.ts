/**
 * OpenAI Embedding Generator with Batching, Rate Limit Resilience, and Retries.
 */

export async function generateEmbedding(text: string): Promise<number[] | null> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    console.warn('[Embeddings] OPENAI_API_KEY is not configured — skipping vector embeddings (using hybrid full-text fallback).');
    return null;
  }

  const cleanedText = text.replace(/\n+/g, ' ').trim();
  if (!cleanedText) return null;

  let retries = 3;
  let delay = 500;

  while (retries > 0) {
    try {
      const res = await fetch('https://api.openai.com/v1/embeddings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          input: cleanedText,
          model: 'text-embedding-3-small',
        }),
        signal: AbortSignal.timeout(10_000),
      });

      if (res.status === 429) {
        // Rate limit hit
        console.warn(`[Embeddings] HTTP 429 rate limit hit. Retrying in ${delay}ms...`);
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay *= 2;
        retries--;
        continue;
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.error(`[Embeddings] OpenAI API error HTTP ${res.status}: ${errText}`);
        return null;
      }

      const data = await res.json();
      return (data?.data?.[0]?.embedding as number[]) ?? null;
    } catch (err) {
      console.warn(`[Embeddings] Network error (retries left: ${retries - 1}):`, err);
      retries--;
      if (retries === 0) return null;
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay *= 2;
    }
  }

  return null;
}

export async function generateBatchEmbeddings(texts: string[]): Promise<(number[] | null)[]> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || texts.length === 0) {
    return texts.map(() => null);
  }

  const results: (number[] | null)[] = [];
  const BATCH_SIZE = 16;

  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE).map((t) => t.replace(/\n+/g, ' ').trim());
    try {
      const res = await fetch('https://api.openai.com/v1/embeddings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          input: batch,
          model: 'text-embedding-3-small',
        }),
        signal: AbortSignal.timeout(15_000),
      });

      if (res.ok) {
        const json = await res.json();
        const batchEmbeddings = (json?.data as { embedding: number[] }[])?.map((item) => item.embedding) || [];
        results.push(...batchEmbeddings);
      } else {
        // Fall back to item-by-item generation if batch failed
        for (const text of batch) {
          results.push(await generateEmbedding(text));
        }
      }
    } catch {
      for (const text of batch) {
        results.push(await generateEmbedding(text));
      }
    }
  }

  return results;
}
