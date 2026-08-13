import { RetrievedChunk } from './hybridRetriever';

export interface SourceIntegrityResult {
  valid: boolean;
  unsupportedUrls: string[];
  cleanedAnswer: string;
  allowedUrls: string[];
}

function normalizeUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.toLowerCase();
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    url.searchParams.sort();

    if ((url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80')) {
      url.port = '';
    }

    return url.toString();
  } catch {
    return null;
  }
}

function urlWithoutQuery(normalizedUrl: string): string | null {
  try {
    const url = new URL(normalizedUrl);
    url.search = '';
    return url.toString();
  } catch {
    return null;
  }
}

function extractHttpUrls(text: string): string[] {
  return Array.from(
    new Set(
      text
        .match(/\bhttps?:\/\/[^\s<>)\]},"']+/gi)
        ?.map((url) => url.replace(/[\].,;:!?]+$/, '')) || []
    )
  );
}

function allowedUrlSet(chunks: RetrievedChunk[]): Set<string> {
  const allowed = new Set<string>();
  for (const chunk of chunks) {
    for (const raw of [chunk.sourceUrl, chunk.canonicalUrl]) {
      if (!raw) continue;
      const normalized = normalizeUrl(raw);
      if (!normalized) continue;
      allowed.add(normalized);
      const noQuery = urlWithoutQuery(normalized);
      if (noQuery) allowed.add(noQuery);
    }
  }
  return allowed;
}

function isAllowedUrl(rawUrl: string, allowed: Set<string>): boolean {
  const normalized = normalizeUrl(rawUrl);
  if (!normalized) return false;
  if (allowed.has(normalized)) return true;

  const noQuery = urlWithoutQuery(normalized);
  return Boolean(noQuery && allowed.has(noQuery));
}

function removeUnsupportedUrls(answer: string, unsupportedUrls: string[]): string {
  let cleaned = answer;
  for (const rawUrl of unsupportedUrls) {
    const escaped = rawUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`\\s*\\(?${escaped}\\)?`, 'g'), '');
  }

  return cleaned
    .replace(/\[([^\]]+)\]\(\s*\)/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function validateSourceIntegrity(answer: string, chunks: RetrievedChunk[]): SourceIntegrityResult {
  const allowed = allowedUrlSet(chunks);
  const urls = extractHttpUrls(answer);
  const unsupportedUrls = urls.filter((url) => !isAllowedUrl(url, allowed));

  return {
    valid: unsupportedUrls.length === 0,
    unsupportedUrls,
    cleanedAnswer: unsupportedUrls.length > 0 ? removeUnsupportedUrls(answer, unsupportedUrls) : answer,
    allowedUrls: Array.from(allowed),
  };
}
