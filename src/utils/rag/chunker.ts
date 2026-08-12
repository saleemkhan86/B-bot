import { computeHash } from './extractor';
import { NormalizedDocument } from './normalizer';

export interface SemanticChunk {
  chunkIndex: number;
  heading: string;
  content: string;
  chunkHash: string;
  contentType: string;
}

const MAX_CHUNK_SIZE = 1000;
const CHUNK_OVERLAP = 150;

/**
 * Splits normalized document into structural semantic chunks.
 * Preserves section context, heading hierarchy, FAQ pairs, and table blocks.
 */
export function chunkDocument(doc: NormalizedDocument): SemanticChunk[] {
  const lines = doc.normalizedMarkdown.split('\n');
  const chunks: SemanticChunk[] = [];

  let currentHeading = doc.title;
  let currentBlock: string[] = [];
  let chunkIndex = 0;

  function flushChunk(headingText: string, contentLines: string[]) {
    const rawContent = contentLines.join('\n').trim();
    if (!rawContent || rawContent.length < 15) return;

    // Attach Context Breadcrumb Prefix
    const breadcrumb = `[Context: ${doc.title}${headingText && headingText !== doc.title ? ' > ' + headingText : ''}]\n`;
    const fullChunkText = `${breadcrumb}${rawContent}`;

    chunks.push({
      chunkIndex: chunkIndex++,
      heading: headingText || doc.title,
      content: fullChunkText,
      chunkHash: computeHash(fullChunkText),
      contentType: doc.contentType,
    });
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const headingMatch = line.match(/^#{1,4}\s+(.+)$/);

    // Structural Heading Boundary
    if (headingMatch) {
      if (currentBlock.length > 0) {
        flushChunk(currentHeading, currentBlock);
        currentBlock = [];
      }
      currentHeading = headingMatch[1].trim();
      currentBlock.push(line);
      continue;
    }

    // FAQ Q&A Pattern Preservation
    const isQuestion = /^(q:|question:|faq:|how|what|why|where|can i|is there|do you)/i.test(line.trim());
    if (isQuestion && currentBlock.length > 0 && currentBlock.join('\n').length > 400) {
      flushChunk(currentHeading, currentBlock);
      currentBlock = [];
    }

    currentBlock.push(line);

    // Size limit check as secondary constraint
    const currentLength = currentBlock.join('\n').length;
    if (currentLength >= MAX_CHUNK_SIZE) {
      flushChunk(currentHeading, currentBlock);

      // Carry over last few lines for smooth overlap
      const overlapLines: string[] = [];
      let overlapLen = 0;
      for (let j = currentBlock.length - 1; j >= 0; j--) {
        overlapLen += currentBlock[j].length;
        if (overlapLen > CHUNK_OVERLAP) break;
        overlapLines.unshift(currentBlock[j]);
      }
      currentBlock = overlapLines;
    }
  }

  if (currentBlock.length > 0) {
    flushChunk(currentHeading, currentBlock);
  }

  return chunks;
}
