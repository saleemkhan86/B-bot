import { extractMainContent, classifyContentType, computeHash, ExtractedPageContent } from './extractor';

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
  errors: { url: string; error: string; code?: string }[];
}

export interface WebsiteCrawler {
  crawl(options: CrawlOptions): Promise<CrawlResult>;
}

export function normalizeUrl(url: string, origin: string): string | null {
  try {
    const parsed = new URL(url, origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

    const originHost = new URL(origin).hostname.replace(/^www\./, '');
    const targetHost = parsed.hostname.replace(/^www\./, '');
    if (targetHost !== originHost) return null;

    parsed.hash = '';

    if (/\.(png|jpe?g|gif|svg|ico|css|js|pdf|zip|tar|gz|mp4|mp3|woff2?)$/i.test(parsed.pathname)) {
      return null;
    }

    return parsed.href;
  } catch {
    return null;
  }
}

function extractLinks(htmlOrMarkdown: string, baseUrl: string): string[] {
  const links: string[] = [];
  // Match HTML hrefs
  const htmlMatches = [...htmlOrMarkdown.matchAll(/href=["']([^"']+)["']/gi)];
  for (const m of htmlMatches) {
    const norm = normalizeUrl(m[1], baseUrl);
    if (norm) links.push(norm);
  }
  // Match Markdown links [text](url)
  const mdMatches = [...htmlOrMarkdown.matchAll(/\[[^\]]+\]\((https?:\/\/[^\s\)]+)\)/gi)];
  for (const m of mdMatches) {
    const norm = normalizeUrl(m[1], baseUrl);
    if (norm) links.push(norm);
  }
  return Array.from(new Set(links));
}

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

    // ── Strategy A: Firecrawl Scrape API ─────────────────────────
    if (firecrawlKey) {
      try {
        console.log(`[Crawler] Firecrawl API scrape starting for: ${targetUrl}`);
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
          signal: AbortSignal.timeout(25_000),
        });

        if (fcRes.ok) {
          const fcData = await fcRes.json();
          const rawMarkdown = fcData?.data?.markdown ?? fcData?.markdown;
          const rawHtml = fcData?.data?.html ?? fcData?.html;
          const metadata = fcData?.data?.metadata ?? fcData?.metadata;
          console.log('[Crawler] Firecrawl response diagnostics:', {
            targetUrl,
            httpOk: fcRes.ok,
            httpStatus: fcRes.status,
            httpStatusText: fcRes.statusText,
            firecrawlRequestId:
              fcRes.headers.get('x-request-id') ||
              fcRes.headers.get('x-firecrawl-request-id') ||
              fcData?.id ||
              fcData?.jobId ||
              fcData?.requestId ||
              fcData?.data?.id ||
              fcData?.data?.jobId ||
              fcData?.data?.requestId ||
              null,
            success: fcData?.success,
            markdownExists: typeof rawMarkdown === 'string' && rawMarkdown.length > 0,
            markdownLength: typeof rawMarkdown === 'string' ? rawMarkdown.length : 0,
            htmlExists: typeof rawHtml === 'string' && rawHtml.length > 0,
            htmlLength: typeof rawHtml === 'string' ? rawHtml.length : 0,
            metadataTitle: typeof metadata?.title === 'string' ? metadata.title : null,
            metadataStatusCode: metadata?.statusCode ?? null,
          });
          const markdown: string = (fcData?.data?.markdown || fcData?.markdown || '').trim();
          const html: string = (fcData?.data?.html || fcData?.html || '').trim();
          const title: string = (fcData?.data?.metadata?.title || fcData?.metadata?.title || domain).trim();
          const description: string = (fcData?.data?.metadata?.description || fcData?.metadata?.description || '').trim();

          // PHASE 4 FIX: If Firecrawl returns valid Markdown, PRESERVE IT DIRECTLY!
          if (markdown.length > 20) {
            const links = extractLinks(html || markdown, targetUrl);
            result.pages.push({
              url: targetUrl,
              canonicalUrl: targetUrl,
              title: title || targetUrl,
              description,
              markdown,
              headings: [],
              links,
              contentType: classifyContentType(targetUrl, markdown),
              contentHash: computeHash(markdown),
            });
            result.pagesCrawled = 1;
            console.log(`[Crawler] Firecrawl Markdown preserved directly for ${targetUrl} (${markdown.length} chars)`);
          } else if (html.length > 50) {
            // Fall back to Cheerio HTML extraction ONLY if Firecrawl Markdown was empty
            const extracted = extractMainContent(html, targetUrl);
            if (extracted.markdown.length > 20) {
              result.pages.push(extracted);
              result.pagesCrawled = 1;
              console.log(`[Crawler] Cheerio extracted from Firecrawl HTML for ${targetUrl} (${extracted.markdown.length} chars)`);
            }
          }
        } else {
          const errText = await fcRes.text().catch(() => '');
          console.warn(`[Crawler] Firecrawl HTTP ${fcRes.status}: ${errText}`);
          result.errors.push({ url: targetUrl, error: `Firecrawl HTTP ${fcRes.status}`, code: 'FIRECRAWL_HTTP_ERROR' });
        }
      } catch (fcErr) {
        console.warn('[Crawler] Firecrawl API exception, switching to fallback:', fcErr);
        result.errors.push({ url: targetUrl, error: String(fcErr), code: 'FIRECRAWL_EXCEPTION' });
      }
    }

    // ── Strategy B: Native Cheerio Crawler (Sitemap + Recursive Links) ──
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
        console.log(`[Crawler] Sitemap discovered ${locMatches.length} URLs`);
      }
    } catch {
      // Optional
    }

    result.pagesDiscovered = queue.length;

    while (queue.length > 0 && result.pagesCrawled < maxPages) {
      const item = queue.shift()!;
      if (visited.has(item.url) || item.depth > maxDepth) continue;

      visited.add(item.url);

      try {
        console.log(`[Crawler] Fetching page (${result.pagesCrawled + 1}/${maxPages}): ${item.url}`);
        const res = await fetch(item.url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) B.bot Knowledge Crawler/1.0',
            Accept: 'text/html,application/xhtml+xml',
          },
          signal: AbortSignal.timeout(10_000),
        });

        if (!res.ok) {
          result.pagesFailed++;
          result.errors.push({ url: item.url, error: `HTTP ${res.status} ${res.statusText}`, code: 'WEBSITE_HTTP_ERROR' });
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
        } else {
          result.pagesFailed++;
          result.errors.push({ url: item.url, error: 'Extraction resulted in zero text', code: 'EXTRACTION_EMPTY' });
        }
      } catch (err: unknown) {
        result.pagesFailed++;
        const msg = err instanceof Error ? err.message : String(err);
        result.errors.push({ url: item.url, error: msg, code: 'WEBSITE_UNREACHABLE' });
      }
    }

    console.log(`[Crawler] Crawl complete for ${domain}. Pages crawled: ${result.pagesCrawled}, failed: ${result.pagesFailed}`);
    return result;
  }
}

export async function crawlWebsite(options: CrawlOptions): Promise<CrawlResult> {
  const crawler: WebsiteCrawler = new FirecrawlWebsiteCrawler();
  return crawler.crawl(options);
}
