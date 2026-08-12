interface ChatMessageInput {
  role: string;
  content: string;
}

/**
 * Rewrites a user query based on recent conversation history so that implicit context is explicitly included.
 * Uses fast pattern heuristics or Groq call if needed.
 */
export async function rewriteQuery(
  rawQuery: string,
  history: ChatMessageInput[] = []
): Promise<string> {
  const query = rawQuery.trim();
  if (!query || history.length === 0) return query;

  // Determine if query is short / ambiguous follow-up
  const isFollowupPattern =
    query.length < 35 ||
    /^(how much|how long|what about|and|why|where|can i|is it|what is the price|price|cost|delivery time|shipping cost|refund period)\b/i.test(
      query
    );

  if (!isFollowupPattern) return query;

  // Extract recent context keywords from last 2 user/assistant messages
  const recentTurns = history.slice(-3);
  const contextText = recentTurns.map((m) => m.content).join(' ');

  // Extract entities (locations, products, plans, topics) from previous messages
  const locationMatch = contextText.match(/\b(mumbai|delhi|bangalore|india|usa|uk|canada|australia|europe)\b/i);
  const planMatch = contextText.match(/\b(try it|starter|apex|pro|premium|enterprise|basic|monthly|annual)\b/i);
  const topicMatch = contextText.match(/\b(shipping|delivery|refund|return|pricing|warranty|cancellation|support)\b/i);

  const entities: string[] = [];
  if (locationMatch && !query.toLowerCase().includes(locationMatch[1].toLowerCase())) {
    entities.push(locationMatch[1]);
  }
  if (planMatch && !query.toLowerCase().includes(planMatch[1].toLowerCase())) {
    entities.push(`${planMatch[1]} plan`);
  }
  if (topicMatch && !query.toLowerCase().includes(topicMatch[1].toLowerCase())) {
    entities.push(topicMatch[1]);
  }

  if (entities.length > 0) {
    const contextualized = `${query} (${entities.join(' ')})`;
    console.log(`[QueryRewriter] Rewrote "${query}" -> "${contextualized}"`);
    return contextualized;
  }

  return query;
}
