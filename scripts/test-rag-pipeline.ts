import { extractMainContent } from '../src/utils/rag/extractor';
import { normalizeDocument } from '../src/utils/rag/normalizer';
import { chunkDocument } from '../src/utils/rag/chunker';
import { rewriteQuery } from '../src/utils/rag/queryRewriter';

console.log('=== B.BOT RAG PIPELINE INTEGRATION TEST ===\n');

// 1. Mock Realistic Web Page HTMLs
const mockPages = [
  {
    url: 'https://myshop.com/',
    html: `
      <!DOCTYPE html>
      <html>
      <head><title>MyShop - Best E-Commerce</title></head>
      <body>
        <header><nav><ul><li><a href="/">Home</a></li><li><a href="/pricing">Pricing</a></li><li><a href="/faq">FAQ</a></li></ul></nav></header>
        <main>
          <h1>Welcome to MyShop</h1>
          <p>We provide world-class products with fast domestic shipping across India and worldwide.</p>
        </main>
        <footer><p>© 2026 MyShop Inc. All rights reserved. Privacy Policy | Terms of Service</p></footer>
      </body>
      </html>
    `,
  },
  {
    url: 'https://myshop.com/pricing',
    html: `
      <!DOCTYPE html>
      <html>
      <head><title>Pricing Plans - MyShop</title></head>
      <body>
        <header><nav><a href="/">Home</a></nav></header>
        <main>
          <h1>Our Subscription Plans</h1>
          <h2>Try It Plan</h2>
          <p>The Try It plan is free for up to 1 bot and 200 pages.</p>
          <h2>Starter Plan</h2>
          <p>The Starter Plan costs ₹1,499/month for up to 2 bots and 1,000 pages.</p>
          <h2>Premium Plan</h2>
          <p>The Premium Plan costs ₹4,999/month for unlimited bots and up to 10,000 pages.</p>
        </main>
        <footer>© 2026 MyShop</footer>
      </body>
      </html>
    `,
  },
  {
    url: 'https://myshop.com/faq',
    html: `
      <!DOCTYPE html>
      <html>
      <head><title>Frequently Asked Questions - MyShop</title></head>
      <body>
        <header><nav><a href="/">Home</a></nav></header>
        <main>
          <h1>Frequently Asked Questions</h1>
          <h2>Shipping & Delivery</h2>
          <p>Q: Do you ship to Mumbai?</p>
          <p>A: Yes! We offer express delivery to Mumbai, Delhi, Bangalore, and all major Indian cities within 2 to 4 business days. Standard shipping costs ₹99, while express shipping to Mumbai costs ₹199.</p>
          
          <h2>Returns & Refunds</h2>
          <p>Q: What is your refund policy?</p>
          <p>A: We offer a 30-day money-back guarantee for all regular items. For sale products, the refund period is strictly 7 business days from delivery date.</p>
        </main>
        <footer>© 2026 MyShop</footer>
      </body>
      </html>
    `,
  },
];

async function runTests() {
  let passed = 0;
  let failed = 0;

  // Test 1: Content Extraction (Nav/Footer Removal)
  console.log('Test 1: Content Extraction & Noise Stripping');
  const extractedFaq = extractMainContent(mockPages[2].html, mockPages[2].url);

  if (
    !extractedFaq.markdown.includes('© 2026 MyShop') &&
    extractedFaq.markdown.includes('Do you ship to Mumbai?') &&
    extractedFaq.contentType === 'faq'
  ) {
    console.log('  PASSED: Navigation/footer stripped, FAQ content preserved.\n');
    passed++;
  } else {
    console.log('  FAILED: Noise was not properly removed.\n');
    failed++;
  }

  // Test 2: Semantic Chunking (FAQ & Heading Preservation)
  console.log('Test 2: Semantic Chunking');
  const normPricing = normalizeDocument(extractMainContent(mockPages[1].html, mockPages[1].url));
  const chunks = chunkDocument(normPricing);

  const premiumChunk = chunks.find((c) => c.content.includes('Premium Plan costs ₹4,999/month'));
  if (premiumChunk && premiumChunk.content.includes('[Context: Pricing Plans - MyShop > Premium Plan]')) {
    console.log('  PASSED: Structural chunking retained section header context breadcrumb.\n');
    passed++;
  } else {
    console.log('  FAILED: Header context breadcrumb missing from chunk.\n');
    failed++;
  }

  // Test 3: Conversational Query Rewriting
  console.log('Test 3: Conversational Query Rewriting (Multi-turn Contextualization)');
  const history = [
    { role: 'user', content: 'Do you ship to Mumbai?' },
    { role: 'assistant', content: 'Yes! We offer express delivery to Mumbai within 2-4 business days.' },
  ];

  const rewritten1 = await rewriteQuery('How much?', history);
  const rewritten2 = await rewriteQuery('How long does it take?', history);

  console.log(`  Query: "How much?" -> Rewritten: "${rewritten1}"`);
  console.log(`  Query: "How long does it take?" -> Rewritten: "${rewritten2}"`);

  if (rewritten1.toLowerCase().includes('mumbai') && rewritten2.toLowerCase().includes('mumbai')) {
    console.log('  PASSED: Conversational follow-ups correctly contextualized.\n');
    passed++;
  } else {
    console.log('  FAILED: Query rewriter did not inject implicit conversation context.\n');
    failed++;
  }

  console.log(`=== SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
}

runTests();
