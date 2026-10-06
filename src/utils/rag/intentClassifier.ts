export type IntentType =
  | 'GREETING'
  | 'THANKS'
  | 'GOODBYE'
  | 'ACKNOWLEDGEMENT'
  | 'CONFUSION'
  | 'CAPABILITIES'
  | 'BOT_IDENTITY'
  | 'HUMAN_HANDOFF'
  | 'BUSINESS_KNOWLEDGE'
  | 'MULTI_QUESTION';

export interface IntentResult {
  intent: IntentType;
  fastReply?: string;
  isMultiQuestion: boolean;
  subQueries: string[];
}

/**
 * Fast, deterministic intent classifier.
 * Bypasses expensive RAG vector retrieval for lightweight conversational turns
 * and detects multi-question requests.
 */
export function classifyIntent(
  rawMessage: string,
  botName = 'B.bot',
  businessName = 'our store'
): IntentResult {
  const msg = rawMessage.trim().toLowerCase();
  const cleanMsg = msg.replace(/[^\w\s]/gi, '').trim();

  // 1. Identity Question ("Who are you?", "What is your name?")
  if (
    /^(who are you|what is your name|who made you|are you a bot|who created you|what are you)\??$/i.test(
      msg
    )
  ) {
    return {
      intent: 'BOT_IDENTITY',
      fastReply: `I'm ${botName}, the support assistant for ${businessName}. How can I help you today?`,
      isMultiQuestion: false,
      subQueries: [rawMessage],
    };
  }

  // 2. Greeting
  if (
    /^(hi|hello|hey|greetings|good morning|good afternoon|good evening|sup|yo|hi there|hello there)$/i.test(
      cleanMsg
    )
  ) {
    return {
      intent: 'GREETING',
      fastReply: `Hey there! 👋 How can I help you with ${businessName} today?`,
      isMultiQuestion: false,
      subQueries: [rawMessage],
    };
  }

  // 3. Thanks
  if (
    /^(thanks|thank you|thx|thanks a lot|thank you so much|appreciate it|great thanks)$/i.test(
      cleanMsg
    )
  ) {
    return {
      intent: 'THANKS',
      fastReply: `You're very welcome! Let me know if you need anything else. 😊`,
      isMultiQuestion: false,
      subQueries: [rawMessage],
    };
  }

  // 4. Goodbye
  if (
    /^(bye|goodbye|see ya|bye bye|have a good day|good night|cya)$/i.test(
      cleanMsg
    )
  ) {
    return {
      intent: 'GOODBYE',
      fastReply: `Goodbye! Have a great day ahead. 👋`,
      isMultiQuestion: false,
      subQueries: [rawMessage],
    };
  }

  // 5. Acknowledgement
  if (/^(ok|okay|got it|cool|k|sure|i see|alright|fine|understood)$/i.test(cleanMsg)) {
    return {
      intent: 'ACKNOWLEDGEMENT',
      fastReply: `👍`,
      isMultiQuestion: false,
      subQueries: [rawMessage],
    };
  }

  // 5b. Confusion / clarification requests (conversational, not business)
  if (
    /^(i'?m confused|i don'?t understand|what do you mean|explain|can you explain|that'?s confusing|i'?m lost|help me understand)\b/i.test(
      cleanMsg
    )
  ) {
    return {
      intent: 'CONFUSION',
      fastReply: `No worries! 😊 What can I help you figure out? Feel free to ask about our plans, features, pricing, or anything else.`,
      isMultiQuestion: false,
      subQueries: [rawMessage],
    };
  }

  // 5c. Meta-questions about capabilities (shouldn't trigger RAG)
  if (
    /^(what can you help me with|what can you do|what do you do|how can you help|what are your capabilities|what are you capable of|tell me about yourself|what services do you offer)\??$/i.test(
      cleanMsg
    )
  ) {
    return {
      intent: 'CAPABILITIES',
      fastReply: `I can help you with questions about ${businessName}'s plans, pricing, features, setup, and support. What would you like to know?`,
      isMultiQuestion: false,
      subQueries: [rawMessage],
    };
  }

  // 6. Explicit Human Support Request
  if (
    /\b(speak to a human|talk to an agent|human support|customer service rep|live agent|connect me to a person)\b/i.test(
      msg
    )
  ) {
    return {
      intent: 'HUMAN_HANDOFF',
      fastReply: `I can certainly connect you with a human support agent. Please leave your Full Name, Email Address, and a brief description of your query so a team member can follow up with you.`,
      isMultiQuestion: false,
      subQueries: [rawMessage],
    };
  }

  // 7. Multi-Question Detection
  const clauses = rawMessage
    .split(/\?|;|\band also\b|\bplus\b|\band\b/i)
    .map((c) => c.trim())
    .filter((c) => c.length > 5);

  const containsMultipleQuestions =
    clauses.length > 1 &&
    (/\b(how|what|why|where|when|can|do|does|is|are|will|could|would)\b/i.test(clauses[0]) &&
      /\b(how|what|why|where|when|can|do|does|is|are|will|could|would)\b/i.test(clauses[1]));


  return {
    intent: containsMultipleQuestions ? 'MULTI_QUESTION' : 'BUSINESS_KNOWLEDGE',
    isMultiQuestion: containsMultipleQuestions,
    subQueries: containsMultipleQuestions ? clauses : [rawMessage],
  };
}
