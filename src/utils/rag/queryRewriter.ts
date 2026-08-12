interface ChatMessageInput {
  role: string;
  content: string;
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

  // 3. Extract recent entities from the last 2 messages
  const recentTurns = history.slice(-2);
  const contextText = recentTurns.map((m) => m.content).join(' ');

  const locationMatch = contextText.match(/\b(mumbai|delhi|bangalore|india|usa|uk|canada|australia|europe)\b/i);
  const planMatch = contextText.match(/\b(try it|starter|apex|pro|premium|enterprise|basic)\b/i);
  const topicMatch = contextText.match(/\b(shipping|delivery|refund|return|pricing|warranty|support)\b/i);

  const entities: string[] = [];
  if (locationMatch && !query.toLowerCase().includes(locationMatch[1].toLowerCase())) {
    entities.push(locationMatch[1]);
  }
  if (planMatch && !query.toLowerCase().includes(planMatch[1].toLowerCase())) {
    entities.push(`${planMatch[1]} plan`);
  }
  if (topicMatch && !query.toLowerCase().includes(topicMatch[1].toLowerCase()) && !/\b(refund|pricing|policy|terms)\b/i.test(query)) {
    entities.push(topicMatch[1]);
  }

  if (entities.length > 0) {
    const contextualized = `${query} (${entities.join(' ')})`;
    console.log(`[QueryRewriter] Rewrote "${query}" -> "${contextualized}"`);
    return contextualized;
  }

  return query;
}
