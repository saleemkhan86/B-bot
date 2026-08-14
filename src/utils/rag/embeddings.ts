/**
 * Embedding Generator - TEMPORARILY DISABLED
 * 
 * Vector embeddings are disabled during migration to FTS-only retrieval.
 * OpenAI embedding API calls have been removed.
 * 
 * This file is kept to maintain import compatibility with other modules.
 * To re-enable embeddings, add a new embedding provider (Groq, HuggingFace, etc.)
 * and restore the API calls.
 */

export async function generateEmbedding(text: string): Promise<number[] | null> {
  // Embeddings disabled - using PostgreSQL full-text search instead
  return null;
}

export async function generateBatchEmbeddings(texts: string[]): Promise<(number[] | null)[]> {
  // Embeddings disabled - using PostgreSQL full-text search instead
  return texts.map(() => null);
}
