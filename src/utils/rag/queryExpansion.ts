/**
 * Generic query preprocessing for retrieval.
 *
 * Strips conversational filler ("how much does ..."), expands with
 * domain-generic synonym groups (cost~price~pricing works for any customer
 * website — SaaS, docs, ecommerce, company sites), and infers a
 * content_type intent using the same taxonomy as ingestion-time
 * classifyContentType so the FTS RPC can apply a metadata boost.
 *
 * Nothing here is specific to B.bot's own website.
 */

const CONVERSATIONAL_STOPWORDS = new Set([
  'how', 'what', 'whats', 'why', 'when', 'where', 'which', 'who', 'whom', 'whose',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am',
  'do', 'does', 'did', 'doing', 'done',
  'can', 'could', 'would', 'will', 'shall', 'should', 'may', 'might', 'must',
  'have', 'has', 'had', 'having',
  'the', 'a', 'an', 'and', 'or', 'not', 'no', 'nor', 'but', 'if', 'then', 'so',
  'of', 'for', 'to', 'in', 'on', 'at', 'with', 'about', 'from', 'by', 'as', 'into',
  'i', 'me', 'my', 'mine', 'we', 'our', 'ours', 'you', 'your', 'yours',
  'it', 'its', 'this', 'that', 'these', 'those', 'there', 'here',
  'please', 'tell', 'know', 'want', 'need', 'like', 'get', 'got',
  'much', 'many', 'also', 'just', 'very', 'really', 'some', 'any', 'all',
  'they', 'them', 'their', 'his', 'her', 'him', 'she', 'he', 'us',
]);

// Domain-generic synonym groups shared by any business website.
const SYNONYM_GROUPS: string[][] = [
  ['cost', 'costs', 'price', 'prices', 'pricing', 'fee', 'fees', 'charge', 'charges', 'paid', 'pay', 'payment', 'subscription', 'subscribe', 'expensive', 'cheap', 'affordable', 'budget'],
  ['help', 'support', 'assist', 'assistance', 'contact', 'reach', 'troubleshoot', 'issue', 'problem'],
  ['buy', 'purchase', 'order', 'checkout', 'shop', 'cart'],
  ['account', 'login', 'log', 'signin', 'signup', 'register', 'password', 'profile'],
  ['refund', 'refunds', 'reimbursement', 'money', 'back'],
  ['cancel', 'cancellation', 'unsubscribe', 'downgrade'],
  ['feature', 'features', 'capability', 'capabilities', 'functionality', 'functionalities', 'offer', 'offers', 'include', 'includes'],
  ['integration', 'integrations', 'integrate', 'connect', 'compatible', 'compatibility', 'api', 'plugin', 'plugins', 'extension'],
  ['shipping', 'ship', 'delivery', 'deliver', 'dispatch'],
  ['trial', 'demo', 'free', 'try'],
  ['team', 'staff', 'company', 'about', 'business'],
];

// Intent detection maps user terms (NOT expanded synonyms) to the ingestion
// content_type taxonomy used by classifyContentType.
const INTENT_TYPE_PATTERNS: { type: string; terms: string[] }[] = [
  { type: 'pricing', terms: ['cost', 'costs', 'price', 'prices', 'pricing', 'fee', 'fees', 'charge', 'charges', 'plan', 'plans', 'subscription', 'subscriptions', 'expensive', 'cheap', 'free', 'trial'] },
  { type: 'policy', terms: ['refund', 'refunds', 'return', 'returns', 'terms', 'privacy', 'policy', 'policies', 'cancellation', 'shipping', 'delivery', 'warranty', 'guarantee', 'legal'] },
  { type: 'product', terms: ['product', 'products', 'item', 'items', 'shop', 'store', 'buy', 'purchase', 'order'] },
  { type: 'faq', terms: ['faq', 'faqs', 'question', 'questions'] },
];

export type ContentTypeBoost = 'pricing' | 'policy' | 'product' | 'faq';

export interface ProcessedQuery {
  original: string;
  /** Query string optimized for the FTS RPC (original terms + synonym expansion). */
  searchQuery: string;
  /** Meaningful original terms (filler stripped). */
  terms: string[];
  /** terms + synonyms, deduplicated. */
  expandedTerms: string[];
  /** Ingestion content_type taxonomy hint when the query implies one. */
  contentTypeBoost?: ContentTypeBoost;
}

function tokenize(text: string): string[] {
  return text
    .replace(/[?!.,;:"'`()\[\]{}]/g, ' ')
    .toLowerCase()
    .split(/[^a-z0-9._-]+/)
    .map((t) => t.replace(/^[._-]+|[._-]+$/g, ''))
    .filter((t) => t.length > 1);
}

export function preprocessQuery(rawQuery: string): ProcessedQuery {
  const original = rawQuery.trim();
  const tokens = tokenize(original);
  const terms = Array.from(new Set(tokens.filter((t) => !CONVERSATIONAL_STOPWORDS.has(t))));

  // Expand: collect synonyms for every original term.
  const expanded = new Set<string>(terms);
  for (const group of SYNONYM_GROUPS) {
    const lowerGroup = group.map((g) => g.toLowerCase());
    if (terms.some((t) => lowerGroup.includes(t))) {
      for (const synonym of group) {
        // Cap expansion so coverage scoring isn't diluted by huge groups.
        if (expanded.size < terms.length + 12) expanded.add(synonym);
      }
    }
  }
  const expandedTerms = Array.from(expanded);

  // Intent → content_type boost (uses only the user's own terms).
  let contentTypeBoost: ContentTypeBoost | undefined;
  for (const pattern of INTENT_TYPE_PATTERNS) {
    if (terms.some((t) => pattern.terms.includes(t))) {
      contentTypeBoost = pattern.type as ContentTypeBoost;
      break;
    }
  }

  const searchQuery = expandedTerms.length > 0 ? expandedTerms.join(' ') : original;

  return { original, searchQuery, terms, expandedTerms, contentTypeBoost };
}
