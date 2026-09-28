import { ExtractedPageContent } from './extractor';

/**
 * ── 3. INTERNAL DOCUMENT FORMAT ────────────────────────────────
 * Consistent internal representation independent of Firecrawl API schema.
 */
export interface InternalDocument {
  sourceId: string;
  sourceType: 'website' | 'file' | 'manual' | string;
  url: string;
  sourceUrl: string;
  canonicalUrl: string;
  title: string;
  description: string;
  headings: string[];
  content: string;
  normalizedMarkdown: string;
  contentType: string;
  contentHash: string;
  metadata: Record<string, unknown>;
  crawlInformation: {
    crawlTimestamp: string;
    contentHash: string;
  };
}

export type NormalizedDocument = InternalDocument;

/**
 * Normalizes page content into structured document format.
 */
export function normalizeDocument(page: ExtractedPageContent, sourceId = ''): InternalDocument {
  const headerBlock = [
    `TITLE: ${page.title}`,
    `URL: ${page.url}`,
    page.canonicalUrl !== page.url ? `CANONICAL: ${page.canonicalUrl}` : '',
    `TYPE: ${page.contentType.toUpperCase()}`,
    `---`,
  ]
    .filter(Boolean)
    .join('\n');

  // Only synthesize an H1 when the page has no top-level heading, otherwise
  // chunks repeat the document title next to the page's own "# <title>".
  const hasH1 = /^#\s+\S/m.test(page.markdown);
  const normalizedMarkdown = hasH1
    ? `${headerBlock}\n\n${page.markdown}`
    : `${headerBlock}\n\n# ${page.title}\n\n${page.markdown}`;

  return {
    sourceId: sourceId || page.contentHash,
    sourceType: 'website',
    url: page.url,
    sourceUrl: page.url,
    canonicalUrl: page.canonicalUrl,
    title: page.title,
    description: page.description,
    headings: page.headings,
    content: page.markdown,
    normalizedMarkdown,
    contentType: page.contentType,
    contentHash: page.contentHash,
    metadata: {
      contentType: page.contentType,
      linksCount: page.links.length,
    },
    crawlInformation: {
      crawlTimestamp: new Date().toISOString(),
      contentHash: page.contentHash,
    },
  };
}
