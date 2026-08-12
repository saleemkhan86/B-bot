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

export function computeHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0;
  }
  return Math.abs(hash).toString(36);
}

export function classifyContentType(url: string, text: string): 'faq' | 'pricing' | 'policy' | 'product' | 'general' {
  const lowerUrl = url.toLowerCase();
  const lowerText = text.toLowerCase();

  if (lowerUrl.includes('faq') || lowerText.includes('frequently asked questions') || lowerText.includes('faq')) {
    return 'faq';
  }
  if (lowerUrl.includes('pricing') || lowerUrl.includes('plans') || lowerText.includes('/month') || lowerText.includes('price')) {
    return 'pricing';
  }
  if (lowerUrl.includes('policy') || lowerUrl.includes('terms') || lowerUrl.includes('refund') || lowerUrl.includes('privacy') || lowerUrl.includes('shipping')) {
    return 'policy';
  }
  if (lowerUrl.includes('product') || lowerUrl.includes('item') || lowerUrl.includes('shop')) {
    return 'product';
  }
  return 'general';
}

/**
 * Extract clean content from HTML using Cheerio.
 * Uses targeted noise selectors so legitimate layout containers are never removed.
 */
export function extractMainContent(html: string, url: string): ExtractedPageContent {
  const $ = cheerio.load(html);

  // 1. Meta & Canonical
  const title = ($('title').first().text() || $('meta[property="og:title"]').attr('content') || '').trim();
  const description = ($('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content') || '').trim();
  const canonicalUrl = ($('link[rel="canonical"]').attr('href') || url).trim();

  // 2. Extract Links before removing elements
  const links: string[] = [];
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    if (href && !href.startsWith('#') && !href.startsWith('javascript:') && !href.startsWith('mailto:')) {
      try {
        const absoluteUrl = new URL(href, url).href;
        links.push(absoluteUrl);
      } catch {
        // ignore
      }
    }
  });

  // 3. Specific Noise Selectors (avoid broad generic class names like .header or .footer or .sidebar)
  const noiseSelectors = [
    'nav',
    'footer:not(article footer)',
    'header:not(article header)',
    'aside',
    '.cookie-banner',
    '.cookie-consent',
    '#cookie-banner',
    '#cookie-consent',
    '.advertisement',
    '.ad-box',
    '.popup-overlay',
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

  // 4. Content Root Selection
  let $contentRoot = $('main, article, #content, .content, .main-content, #main, body').first();
  if (!$contentRoot.length) {
    $contentRoot = $('body');
  }

  // 5. Headings
  const headings: string[] = [];
  $contentRoot.find('h1, h2, h3, h4').each((_, el) => {
    const text = $(el).text().trim();
    if (text) headings.push(text);
  });

  // 6. Traverse contents (both element and text nodes)
  const markdownLines: string[] = [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function processNode($node: cheerio.Cheerio<any>) {
    $node.contents().each((_, child) => {
      if (child.type === 'text') {
        const text = $(child).text().replace(/\s+/g, ' ').trim();
        if (text && text.length > 2) markdownLines.push(text);
        return;
      }

      if (child.type === 'tag') {
        const $child = $(child);
        const tag = child.name.toLowerCase();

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
      }
    });
  }

  processNode($contentRoot);

  let rawMarkdown = markdownLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Fallback to text accumulation if node traversal yielded little text
  if (!rawMarkdown || rawMarkdown.length < 50) {
    rawMarkdown = $contentRoot.text().replace(/\s+/g, ' ').trim();
  }

  const contentType = classifyContentType(url, rawMarkdown);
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
