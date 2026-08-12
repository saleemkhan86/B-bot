import { extractMainContent, ExtractedPageContent } from './extractor';

export interface CrawlOptions {
  startingUrl: string;
  maxPages?: number;
  maxDepth?: number;
  timeoutMs?: number;
}

export interface CrawlResult {
  startingUrl: string;
  domain: string;
  pagesDiscovered: number;
  pagesCrawled: number;
  pagesFailed: number;
  pages: ExtractedPageContent[];
  errors: { url: string; error: string }[];
}

/**
 * ── 23. FIRECRAWL ABSTRACTION INTERFACE ──────────────────────────
 * Clean abstraction allowing provider replacement without rewriting ingestion/RAG logic.
 */
export interface WebsiteCrawler {
  crawl(options: CrawlOptions): Promise<CrawlResult>;
}

/**
 * Normalizes a URL (removes trailing slashes, fragments, and queries where appropriate)
 */
export function normalizeUrl(url: string, origin: string): string | null {
  try {
    const parsed = new URL(url, origin);
    // Only HTTP / HTTPS
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

    // Strict same-domain enforcement
    const originHost = new URL(origin).hostname.replace(/^www\./, '');
    const targetHost = parsed.hostname.replace(/^www\./, '');
    if (targetHost !== originHost) return null;

    // Remove hash/fragment
    parsed.hash = '';

    // Ignore static asset extensions
    if (/\.(png|jpe?g|gif|svg|ico|css|js|pdf|zip|tar|gz|mp4|mp3|woff2?)$/i.test(parsed.pathname)) {
      return null;
    }

    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Primary Firecrawl Crawler Implementation with Native Cheerio Fallback
 */
export class FirecrawlWebsiteCrawler implements WebsiteCrawler {
  async crawl(options: CrawlOptions): Promise<CrawlResult> {
    let targetUrl = options.startingUrl.trim();
    if (!/^https?:\/\//i.test(targetUrl)) {
      targetUrl = `https://${targetUrl}`;
    }

    const parsedStart = new URL(targetUrl);
    const domain = parsedStart.hostname;
    const maxPages = options.maxPages || 15;
    const maxDepth = options.maxDepth || 2;
    const firecrawlKey = process.env.FIRECRAWL_API_KEY;

    const result: CrawlResult = {
      startingUrl: targetUrl,
      domain,
      pagesDiscovered: 1,
      pagesCrawled: 0,
      pagesFailed: 0,
      pages: [],
      errors: [],
    };

    // ── Strategy A: Firecrawl Scrape / Crawl API ─────────────────
    if (firecrawlKey) {
      try {
        console.log(`[FirecrawlWebsiteCrawler] Firecrawl API scrape starting for ${targetUrl}`);
        const fcRes = await fetch('https://api.firecrawl.dev/v1/scrape', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${firecrawlKey}`,
          },
          body: JSON.stringify({
            url: targetUrl,
            formats: ['markdown', 'html'],
            onlyMainContent: true,
          }),
          signal: AbortSignal.timeout(20_000),
        });

        if (fcRes.ok) {
          const fcData = await fcRes.json();
          const html = fcData?.data?.html || fcData?.html || '';
          const markdown = fcData?.data?.markdown || fcData?.markdown || '';

          if (html || markdown) {
            const extracted = html
              ? extractMainContent(html, targetUrl)
              : {
                  url: targetUrl,
                  canonicalUrl: targetUrl,
                  title: fcData?.data?.metadata?.title || domain,
                  description: fcData?.data?.metadata?.description || '',
                  markdown: markdown.trim(),
                  headings: [],
                  links: [],
                  contentType: 'general' as const,
                  contentHash: Math.abs(markdown.length).toString(36),
                };

            result.pages.push(extracted);
            result.pagesCrawled = 1;
            console.log(`[FirecrawlWebsiteCrawler] Firecrawl succeeded for ${targetUrl} (${extracted.markdown.length} chars)`);
          }
        }
      } catch (fcErr) {
        console.warn('[FirecrawlWebsiteCrawler] Firecrawl API exception, switching to native fallback:', fcErr);
      }
    }

    // ── Strategy B: Native Recursive Cheerio Crawler (Sitemap + Links) ─
    const queue: { url: string; depth: number }[] = [{ url: targetUrl, depth: 0 }];
    const visited = new Set<string>();

    if (result.pages.length > 0) {
      visited.add(targetUrl);
      for (const link of result.pages[0].links) {
        const norm = normalizeUrl(link, targetUrl);
        if (norm && !visited.has(norm)) {
          queue.push({ url: norm, depth: 1 });
        }
      }
    }

    // Sitemap Discovery
    try {
      const sitemapUrl = `${parsedStart.origin}/sitemap.xml`;
      const smRes = await fetch(sitemapUrl, { signal: AbortSignal.timeout(5_000) });
      if (smRes.ok) {
        const xml = await smRes.text();
        const locMatches = [...xml.matchAll(/<loc>([^<]+)<\/loc>/gi)];
        for (const match of locMatches) {
          const norm = normalizeUrl(match[1].trim(), targetUrl);
          if (norm && !visited.has(norm)) {
            queue.push({ url: norm, depth: 1 });
          }
        }
        console.log(`[FirecrawlWebsiteCrawler] Sitemap discovered ${locMatches.length} URLs`);
      }
    } catch {
      // Optional sitemap
    }

    result.pagesDiscovered = queue.length;

    while (queue.length > 0 && result.pagesCrawled < maxPages) {
      const item = queue.shift()!;
      if (visited.has(item.url) || item.depth > maxDepth) continue;

      visited.add(item.url);

      try {
        console.log(`[FirecrawlWebsiteCrawler] Fetching page (${result.pagesCrawled + 1}/${maxPages}): ${item.url}`);
        const res = await fetch(item.url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) B.bot Knowledge Crawler/1.0',
            Accept: 'text/html,application/xhtml+xml',
          },
          signal: AbortSignal.timeout(10_000),
        });

        if (!res.ok) {
          result.pagesFailed++;
          result.errors.push({ url: item.url, error: `HTTP ${res.status} ${res.statusText}` });
          continue;
        }

        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('text/html') && !contentType.includes('xhtml')) {
          continue;
        }

        const html = await res.text();
        const extracted = extractMainContent(html, item.url);

        if (extracted.markdown.length > 20) {
          result.pages.push(extracted);
          result.pagesCrawled++;

          if (item.depth < maxDepth) {
            for (const link of extracted.links) {
              const norm = normalizeUrl(link, targetUrl);
              if (norm && !visited.has(norm)) {
                queue.push({ url: norm, depth: item.depth + 1 });
              }
            }
          }
        }
      } catch (err: unknown) {
        result.pagesFailed++;
        const msg = err instanceof Error ? err.message : String(err);
        result.errors.push({ url: item.url, error: msg });
      }
    }

    console.log(`[FirecrawlWebsiteCrawler] Complete for ${domain}. Crawled: ${result.pagesCrawled}, Failed: ${result.pagesFailed}`);
    return result;
  }
}

/**
 * Exported crawler function using the FirecrawlWebsiteCrawler abstraction
 */
export async function crawlWebsite(options: CrawlOptions): Promise<CrawlResult> {
  const crawler: WebsiteCrawler = new FirecrawlWebsiteCrawler();
  return crawler.crawl(options);
}
