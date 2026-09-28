interface ChatMessageInput {
  role: string;
  content: string;
}

// Mid-sentence capitalized words that are never entities.
const ENTITY_BLOCKLIST = new Set([
  'we', 'you', 'they', 'our', 'your', 'their', 'this', 'that', 'these', 'those',
  'how', 'what', 'when', 'where', 'why', 'who', 'can', 'does', 'did', 'is', 'are',
  'do', 'don', 'if', 'but', 'and', 'for', 'with', 'the', 'yes', 'no', 'not',
  'here', 'there', 'please', 'thank', 'thanks', 'hi', 'hey', 'hello', 'bot',
]);

const TOPIC_PATTERN = /\b(shipping|delivery|refund|return|pricing|warranty|support|subscription|plan|account)\b/i;

/**
 * Extracts likely entities (proper nouns) from recent conversation turns.
 * Generic across customer sites: works for B.bot's "Starter/Apex" plans,
 * a bakery's "Wedding Cakes", or a clinic's "Delhi branch" equally — no
 * hardcoded business vocabulary.
 */
function extractEntitiesFromHistory(text: string): string[] {
  const found = new Set<string>();
  const sentences = text.split(/(?<=[.!?])\s+/);

  for (const sentence of sentences) {
    const words = sentence.match(/\b[A-Za-z][A-Za-z'-]*\b/g) || [];
    // Skip the first word of each sentence — its capitalization is syntactic.
    for (let i = 1; i < words.length; i++) {
      const word = words[i];
      if (word.length >= 3 && /^[A-Z]/.test(word) && !ENTITY_BLOCKLIST.has(word.toLowerCase())) {
        found.add(word);
      }
    }
  }

  return Array.from(found).slice(0, 2);
}

/**
 * ── 11. CONVERSATION-AWARE QUERY REWRITING ─────────────────────
 * Contextualizes ambiguous multi-turn follow-ups (e.g. "Do you ship to Mumbai?" -> "How much?" -> "How much does shipping to Mumbai cost?")
 * Preserves standalone topic questions without adding stale context.
 */
export async function rewriteQuery(
  rawQuery: string,
  history: ChatMessageInput[] = []
): Promise<string> {
  const query = rawQuery.trim();
  if (!query || history.length === 0) return query;

  // 1. Standalone topic switch check (e.g. "What is your refund policy?")
  const isExplicitStandalone = /^(what is your|how to|where is the|tell me about|do you have|what are the)\s+(refund|pricing|policy|terms|support|plans|features|shipping|return)/i.test(
    query
  );
  if (isExplicitStandalone) return query;

  // 2. Identify ambiguous follow-up patterns
  const isFollowupPattern =
    /^(how much|how long|what about|and|why|where|can i|is it|what does it cost|delivery time|cost|price)\b/i.test(
      query
    ) ||
    (query.length < 20 && !/\b(refund|pricing|policy|terms|support)\b/i.test(query));

  if (!isFollowupPattern) return query;

  // 3. Extract entities from the last 2 messages
  const recentTurns = history.slice(-2);
  const contextText = recentTurns.map((m) => m.content).join(' ');

  const entities: string[] = extractEntitiesFromHistory(contextText)
    .filter((entity) => !query.toLowerCase().includes(entity.toLowerCase()));

  const topicMatch = contextText.match(TOPIC_PATTERN);
  if (
    topicMatch &&
    !query.toLowerCase().includes(topicMatch[1].toLowerCase()) &&
    !/\b(refund|pricing|policy|terms)\b/i.test(query)
  ) {
    entities.push(topicMatch[1]);
  }

  if (entities.length > 0) {
    const contextualized = `${query} (${entities.slice(0, 3).join(' ')})`;
    console.log(`[QueryRewriter] Rewrote "${query}" -> "${contextualized}"`);
    return contextualized;
  }

  return query;
}
