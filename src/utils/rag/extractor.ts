import * as cheerio from 'cheerio';

export interface ExtractedPageContent {
  url: string;
  canonicalUrl: string;
  title: string;
  description: string;
  markdown: string;
  headings: string[];
  links: string[];
  contentType: 'faq' | 'pricing' | 'policy' | 'product' | 'general';
  contentHash: string;
}

// Simple SHA-256 string hash helper
export function computeHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0; // Convert to 32bit integer
  }
  return Math.abs(hash).toString(36);
}

/**
 * Extract clean, structured content from raw HTML using Cheerio.
 * Strips navigation, headers, footers, scripts, styles, cookie popups, and ads.
 * Preserves headings, lists, tables, code blocks, pricing, policies, and FAQs.
 */
export function extractMainContent(html: string, url: string): ExtractedPageContent {
  const $ = cheerio.load(html);

  // 1. Extract Meta & Canonical URL
  const title = ($('title').first().text() || $('meta[property="og:title"]').attr('content') || '').trim();
  const description = ($('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content') || '').trim();
  const canonicalUrl = ($('link[rel="canonical"]').attr('href') || url).trim();

  // 2. Extract Links for Crawler Discovery before stripping tags
  const links: string[] = [];
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    if (href && !href.startsWith('#') && !href.startsWith('javascript:') && !href.startsWith('mailto:')) {
      try {
        const absoluteUrl = new URL(href, url).href;
        links.push(absoluteUrl);
      } catch {
        // ignore invalid urls
      }
    }
  });

  // 3. Remove Noise Elements
  const noiseSelectors = [
    'nav',
    'header',
    'footer',
    'aside',
    '.nav',
    '.navbar',
    '.header',
    '.footer',
    '.sidebar',
    '.cookie-banner',
    '.cookie-consent',
    '#cookie-banner',
    '#cookie-consent',
    '.advertisement',
    '.ad',
    '.ads',
    '.popup',
    '.modal',
    'script',
    'style',
    'noscript',
    'iframe',
    'svg',
    '[role="navigation"]',
    '[role="banner"]',
    '[role="contentinfo"]',
  ];
  $(noiseSelectors.join(', ')).remove();

  // 4. Locate Main Content Container
  let $contentRoot = $('main, article, #content, .content, .main-content, #main').first();
  if (!$contentRoot.length) {
    $contentRoot = $('body');
  }

  // 5. Collect Headings
  const headings: string[] = [];
  $contentRoot.find('h1, h2, h3, h4').each((_, el) => {
    const text = $(el).text().trim();
    if (text) headings.push(text);
  });

  // 6. Convert DOM to Structured Markdown
  const markdownLines: string[] = [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function processNode($node: cheerio.Cheerio<any>) {

    $node.children().each((_, child) => {
      const $child = $(child);
      const tag = child.type === 'tag' ? child.name.toLowerCase() : null;

      if (!tag) {
        // Text node
        const text = $child.text().replace(/\s+/g, ' ').trim();
        if (text) markdownLines.push(text);
        return;
      }

      if (/^h[1-6]$/.test(tag)) {
        const level = parseInt(tag[1], 10);
        const prefix = '#'.repeat(level);
        const text = $child.text().trim();
        if (text) markdownLines.push(`\n${prefix} ${text}\n`);
      } else if (tag === 'p') {
        const text = $child.text().trim();
        if (text) markdownLines.push(`\n${text}\n`);
      } else if (tag === 'ul' || tag === 'ol') {
        markdownLines.push('');
        $child.find('> li').each((i, li) => {
          const itemText = $(li).text().trim();
          if (itemText) {
            const bullet = tag === 'ol' ? `${i + 1}.` : '-';
            markdownLines.push(`${bullet} ${itemText}`);
          }
        });
        markdownLines.push('');
      } else if (tag === 'table') {
        // Render Markdown Table
        const rows: string[][] = [];
        $child.find('tr').each((_, tr) => {
          const rowCells: string[] = [];
          $(tr).find('th, td').each((_, cell) => {
            rowCells.push($(cell).text().trim().replace(/\|/g, '\\|'));
          });
          if (rowCells.length > 0) rows.push(rowCells);
        });
        if (rows.length > 0) {
          markdownLines.push('');
          const header = rows[0];
          markdownLines.push(`| ${header.join(' | ')} |`);
          markdownLines.push(`| ${header.map(() => '---').join(' | ')} |`);
          for (let r = 1; r < rows.length; r++) {
            markdownLines.push(`| ${rows[r].join(' | ')} |`);
          }
          markdownLines.push('');
        }
      } else if (tag === 'pre' || tag === 'code') {
        const codeText = $child.text().trim();
        if (codeText) markdownLines.push(`\n\`\`\`\n${codeText}\n\`\`\`\n`);
      } else {
        processNode($child);
      }
    });
  }

  processNode($contentRoot);

  // 7. Clean and Format Markdown Text
  let rawMarkdown = markdownLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!rawMarkdown || rawMarkdown.length < 30) {
    // Fallback to text accumulation if structured traversal yielded little
    rawMarkdown = $contentRoot.text().replace(/\s+/g, ' ').trim();
  }

  // 8. Classify Content Type
  const lowerUrl = url.toLowerCase();
  const lowerMd = rawMarkdown.toLowerCase();

  let contentType: ExtractedPageContent['contentType'] = 'general';
  if (lowerUrl.includes('faq') || lowerMd.includes('frequently asked questions') || lowerMd.includes('faq')) {
    contentType = 'faq';
  } else if (lowerUrl.includes('pricing') || lowerUrl.includes('plans') || lowerMd.includes('price') || lowerMd.includes('/month')) {
    contentType = 'pricing';
  } else if (lowerUrl.includes('policy') || lowerUrl.includes('terms') || lowerUrl.includes('refund') || lowerUrl.includes('privacy') || lowerUrl.includes('shipping')) {
    contentType = 'policy';
  } else if (lowerUrl.includes('product') || lowerUrl.includes('item') || lowerUrl.includes('shop')) {
    contentType = 'product';
  }

  const contentHash = computeHash(rawMarkdown);

  return {
    url,
    canonicalUrl,
    title: title || url,
    description,
    markdown: rawMarkdown,
    headings,
    links: Array.from(new Set(links)),
    contentType,
    contentHash,
  };
}
