// Best-effort in-memory sliding-window rate limiter. On serverless deployments
// (Netlify functions) each instance has its own counters, so this is a first
// line of defense; Supabase's built-in email rate limits provide a second.
const buckets = new Map<string, number[]>();

export function rateLimit(key: string, maxHits: number, windowMs: number): boolean {
  const now = Date.now();
  const hits = (buckets.get(key) ?? []).filter((t) => now - t < windowMs);

  if (hits.length >= maxHits) {
    buckets.set(key, hits);
    return false;
  }

  hits.push(now);
  buckets.set(key, hits);

  if (buckets.size > 10_000) {
    for (const [k, v] of buckets) {
      if (v.length === 0) buckets.delete(k);
    }
  }
  return true;
}
