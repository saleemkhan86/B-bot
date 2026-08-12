import fs from 'fs';
import path from 'path';
import { crawlWebsite } from '../src/utils/rag/crawler';
import { normalizeDocument } from '../src/utils/rag/normalizer';
import { chunkDocument } from '../src/utils/rag/chunker';

try {
  const envPath = path.join(process.cwd(), '.env.local');
  if (fs.existsSync(envPath)) {
    const envConfig = fs.readFileSync(envPath, 'utf8');
    envConfig.split('\n').forEach((line) => {
      const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
      if (match) {
        const key = match[1];
        let value = match[2] || '';
        if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
        if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
        process.env[key] = value.trim();
      }
    });
  }
} catch {}

async function testWebsitePipeline(url: string, siteType: string) {
  console.log(`\n==================================================`);
  console.log(`[Phase 10 Test] Testing ${siteType}: ${url}`);

  const start = Date.now();
  const crawlResult = await crawlWebsite({ startingUrl: url, maxPages: 2 });
  const elapsedMs = Date.now() - start;

  console.log(`  Crawl Elapsed Time: ${elapsedMs}ms`);
  console.log(`  Discovered: ${crawlResult.pagesDiscovered}, Crawled: ${crawlResult.pagesCrawled}, Failed: ${crawlResult.pagesFailed}`);

  if (crawlResult.pages.length === 0) {
    console.error(`  [FAIL] Pipeline returned 0 pages for ${url}`);
    if (crawlResult.errors.length > 0) {
      console.error(`  First error:`, crawlResult.errors[0]);
    }
    return false;
  }

  let totalChunks = 0;
  let totalChars = 0;

  for (const page of crawlResult.pages) {
    const norm = normalizeDocument(page);
    const chunks = chunkDocument(norm);
    totalChunks += chunks.length;
    for (const c of chunks) totalChars += c.content.length;
    
    console.log(`  Page "${page.title}" (${page.url})`);
    console.log(`    Extracted Markdown Length: ${page.markdown.length}`);
    console.log(`    Normalized Length: ${norm.normalizedMarkdown.length}`);
    console.log(`    Chunks Created: ${chunks.length}`);
  }

  console.log(`  [SUMMARY] Total Chunks: ${totalChunks}, Total Characters: ${totalChars}`);

  if (totalChunks > 0 && totalChars > 100) {
    console.log(`  [PASS] ${siteType} successfully ingested!`);
    return true;
  } else {
    console.error(`  [FAIL] Ingestion produced zero or invalid chunks`);
    return false;
  }
}

async function runRealWebsiteTests() {
  const sites = [
    { url: 'https://example.com', type: 'Simple Static Site' },
    { url: 'https://stripe.com/docs', type: 'Documentation Site' },
    { url: 'https://books.toscrape.com', type: 'E-commerce Site' },
    { url: 'https://react.dev', type: 'React/Next.js Site' },
  ];

  let passed = 0;
  let failed = 0;

  for (const site of sites) {
    const ok = await testWebsitePipeline(site.url, site.type);
    if (ok) passed++;
    else failed++;
  }

  console.log(`\n==================================================`);
  console.log(`=== REAL WEBSITE INGESTION TEST RESULTS: ${passed} PASSED, ${failed} FAILED ===`);
  
  if (failed > 0) {
    process.exit(1);
  }
}

runRealWebsiteTests();
