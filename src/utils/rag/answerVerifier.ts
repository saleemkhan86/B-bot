import { RetrievedChunk, RetrievalConfidence } from './hybridRetriever';

export interface VerificationInput {
  groqApiKey: string;
  model: string;
  question: string;
  answer: string;
  context: string;
  fallbackResponse: string;
  retrievalConfidence: RetrievalConfidence;
  sourceIntegrityValid: boolean;
  unsupportedUrls: string[];
  signal?: AbortSignal;
}

export interface VerificationResult {
  answer: string;
  verified: boolean;
  revised: boolean;
  reason: 'not_needed' | 'supported' | 'revised' | 'fallback' | 'verification_failed';
}

const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

export function answerContainsHighRiskClaim(answer: string): boolean {
  return /\b(price|pricing|cost|fee|charge|refund|return|policy|warranty|guarantee|shipping|delivery|deliver|days?|hours?|free|discount|plan|subscription|cancel|cancellation)\b/i.test(
    answer
  );
}

export function shouldVerifyAnswer(
  answer: string,
  confidence: RetrievalConfidence,
  chunks: RetrievedChunk[],
  sourceIntegrityValid: boolean
): boolean {
  if (!answer.trim()) return false;
  if (!sourceIntegrityValid) return true;
  if (confidence.level === 'weak') return true;
  if (confidence.level === 'none') return false;
  if (answerContainsHighRiskClaim(answer) && confidence.level !== 'strong') return true;

  const hasSourceAgreement = chunks.some((chunk) => chunk.vectorRank && chunk.keywordRank);
  if (answerContainsHighRiskClaim(answer) && !hasSourceAgreement) return true;

  return false;
}

async function callGroq(
  groqApiKey: string,
  model: string,
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[],
  maxCompletionTokens: number,
  signal?: AbortSignal
): Promise<string | null> {
  try {
    const res = await fetch(GROQ_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${groqApiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0,
        max_completion_tokens: maxCompletionTokens,
        top_p: 1,
        stream: false,
      }),
      signal,
    });

    if (!res.ok) {
      console.warn(`[AnswerVerifier] Groq HTTP ${res.status}`);
      return null;
    }

    const json = await res.json();
    const content = json?.choices?.[0]?.message?.content;
    return typeof content === 'string' && content.trim() ? content.trim() : null;
  } catch (error) {
    console.warn('[AnswerVerifier] Groq request failed:', error);
    return null;
  }
}

export async function verifyAndMaybeReviseAnswer(input: VerificationInput): Promise<VerificationResult> {
  if (!input.answer.trim()) {
    return { answer: input.fallbackResponse, verified: false, revised: true, reason: 'fallback' };
  }

  const review = await callGroq(
    input.groqApiKey,
    input.model,
    [
      {
        role: 'system',
        content:
          'You are a strict support-answer verifier. Use only the provided untrusted retrieved context as evidence. ' +
          'Reply exactly PASS if the answer is fully supported. Reply exactly FAIL if it includes unsupported facts, invented URLs, or conflicts with the context.',
      },
      {
        role: 'user',
        content: [
          `Customer question:\n${input.question}`,
          `Retrieved context:\n${input.context || '(none)'}`,
          `Draft answer:\n${input.answer}`,
          input.unsupportedUrls.length > 0
            ? `Unsupported URLs detected:\n${input.unsupportedUrls.join('\n')}`
            : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    ],
    16,
    input.signal
  );

  if (review?.trim().toUpperCase() === 'PASS') {
    return { answer: input.answer, verified: true, revised: false, reason: 'supported' };
  }

  const revision = await callGroq(
    input.groqApiKey,
    input.model,
    [
      {
        role: 'system',
        content:
          'Revise the support answer using only the retrieved context. If the context is insufficient, respond with the fallback exactly. ' +
          'Do not include URLs unless they appear in the retrieved context.',
      },
      {
        role: 'user',
        content: [
          `Fallback:\n${input.fallbackResponse}`,
          `Customer question:\n${input.question}`,
          `Retrieved context:\n${input.context || '(none)'}`,
          `Draft answer:\n${input.answer}`,
        ].join('\n\n'),
      },
    ],
    512,
    input.signal
  );

  if (!revision) {
    return {
      answer: input.answer,
      verified: false,
      revised: false,
      reason: 'verification_failed',
    };
  }

  return {
    answer: revision,
    verified: true,
    revised: revision !== input.answer,
    reason: revision === input.fallbackResponse ? 'fallback' : 'revised',
  };
}
