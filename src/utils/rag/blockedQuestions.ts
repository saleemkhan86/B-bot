import { createClient } from '@supabase/supabase-js';
// Embeddings disabled - using PostgreSQL FTS only

export interface BlockedQuestionMatch {
  blocked: boolean;
  category?: string;
  fallbackResponse?: string;
  similarity?: number;
  threshold?: number;
  matchedExample?: string;
  queryEmbedding?: number[] | null;
  reason: 'disabled' | 'no_examples' | 'matched' | 'below_threshold' | 'embedding_unavailable' | 'error';
}

interface BlockedQuestionRow {
  id: string;
  category: string;
  example_question: string;
  fallback_response?: string | null;
  threshold?: number | null;
  embedding?: number[] | string | null;
}

function getAdminDb() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error('[BlockedQuestions] Supabase credentials missing');
  return createClient(url, key, { auth: { persistSession: false } });
}

function parseEmbedding(value: number[] | string | null | undefined): number[] | null {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'string') return null;

  const trimmed = value.trim();
  if (!trimmed) return null;

  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed.map(Number).filter(Number.isFinite) : null;
  } catch {
    const numeric = trimmed
      .replace(/^\[/, '')
      .replace(/\]$/, '')
      .split(',')
      .map((part) => Number(part.trim()))
      .filter(Number.isFinite);
    return numeric.length > 0 ? numeric : null;
  }
}

function cosineSimilarity(left: number[], right: number[]): number | null {
  if (left.length === 0 || left.length !== right.length) return null;

  let dot = 0;
  let leftMag = 0;
  let rightMag = 0;

  for (let i = 0; i < left.length; i++) {
    dot += left[i] * right[i];
    leftMag += left[i] * left[i];
    rightMag += right[i] * right[i];
  }

  const denominator = Math.sqrt(leftMag) * Math.sqrt(rightMag);
  return denominator > 0 ? dot / denominator : null;
}

async function getExampleEmbedding(
  db: ReturnType<typeof getAdminDb>,
  row: BlockedQuestionRow
): Promise<number[] | null> {
  // Embeddings disabled - return null
  return null;
}

export async function evaluateBlockedQuestion(
  botId: string,
  question: string,
  queryEmbedding?: number[] | null
): Promise<BlockedQuestionMatch> {
  const cleanQuestion = question.trim();
  if (!cleanQuestion) return { blocked: false, reason: 'disabled' };

  try {
    const db = getAdminDb();
    const { data, error } = await db
      .from('bot_blocked_question_examples')
      .select('id, category, example_question, fallback_response, threshold, embedding')
      .eq('bot_id', botId)
      .eq('enabled', true)
      .limit(200);

    if (error) {
      if (error.code === '42P01' || error.message.toLowerCase().includes('does not exist')) {
        return { blocked: false, reason: 'disabled' };
      }
      console.warn('[BlockedQuestions] query failed:', error.message);
      return { blocked: false, reason: 'error' };
    }

    const rows = (data || []) as BlockedQuestionRow[];
    if (rows.length === 0) return { blocked: false, reason: 'no_examples' };

    // Embeddings disabled - cannot compare semantic similarity
    return { blocked: false, reason: 'embedding_unavailable' };
  } catch (error) {
    console.warn('[BlockedQuestions] evaluation failed:', error);
    return { blocked: false, reason: 'error' };
  }
}
