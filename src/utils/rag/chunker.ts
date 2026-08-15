import { computeHash } from './extractor';
import { NormalizedDocument } from './normalizer';

export interface SemanticChunk {
  chunkIndex: number;
  heading: string;
  content: string;
  chunkHash: string;
  contentType: string;
}

// Larger chunks for better context retention
const MAX_CHUNK_SIZE = 1400;  // Increased from 600
const MIN_CHUNK_SIZE = 200;   // Increased from 100
const CHUNK_OVERLAP = 220;    // Increased from 80

// Common navigation/boilerplate patterns to filter
const NOISE_PATTERNS = [
  /^(home|menu|navigation|skip to|cookie|privacy|terms|contact us|about us|login|sign up|register)/i,
  /^(copyright|©|all rights reserved|powered by|made with)/i,
  /^follow us on|social media|newsletter subscribe/i,
  /(?:^|\s)read more(?:$|\s)/i,
  /^(search|search this site|search for)/i,
];

// HARD SECTION BOUNDARIES - Force new chunk at these headings
// This prevents mixing pricing, features, FAQ, etc. in same chunk
const HARD_SECTION_BREAKS = [
  /^(pricing|pricing plans?|plans? and pricing|cost|prices?)/i,
  /^(features?|key features|capabilities)/i,
  /^(faq|frequently asked questions|common questions|questions)/i,
  /^(testimonials|reviews|customer feedback|ratings)/i,
  /^(contact|contact us|get in touch|support)/i,
  /^(about|about us|our story|company)/i,
  /^(benefits|advantages|why choose us)/i,
  /^(how it works|getting started|installation|setup)/i,
  /^(integrations|compatibility|works with)/i,
  /^(security|privacy|data protection)/i,
  /^(pricing|features|faq|testimonials|contact|about|benefits|how it works|integrations|security)/i,
];

/**
 * Check if text is noise (navigation, footer, etc.)
 */
function isNoiseLine(line: string): boolean {
  const trimmed = line.trim().toLowerCase();
  if (trimmed.length < 3) return true;
  
  // Skip separator lines
  if (/^[-*_]{3,}$/.test(trimmed)) return true;
  if (/^\|?[-:]+\|/.test(trimmed)) return true;
  
  for (const pattern of NOISE_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }
  return false;
}

/**
 * Clean and normalize chunk content
 */
function cleanChunkContent(content: string): string {
  return content
    .split('\n')
    .filter(line => !isNoiseLine(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Splits normalized document into structural semantic chunks with improved boundaries.
 * 
 * Improvements:
 * - Larger chunks (1400 chars max) for better context retention
 * - Hard section boundaries for pricing/features/FAQ etc.
 * - Better overlap (220 chars) for context continuity
 * - Preserves page_title in every chunk
 * - Prevents homepage sections from mixing
 * - Force splits at major section headings
 */
export function chunkDocument(doc: NormalizedDocument): SemanticChunk[] {
  const lines = doc.normalizedMarkdown.split('\n');
  const chunks: SemanticChunk[] = [];

  // Track the heading hierarchy
  let currentHeading = doc.title;
  let parentHeading = '';
  let chunkIndex = 0;
  let currentBlock: string[] = [];

  function flushChunk(headingText: string, contentLines: string[]) {
    const rawContent = cleanChunkContent(contentLines.join('\n'));
    if (!rawContent || rawContent.length < MIN_CHUNK_SIZE) return;

    // Build context path
    const contextPath = parentHeading && parentHeading !== doc.title
      ? `${doc.title} > ${parentHeading} > ${headingText}`
      : doc.title !== headingText
        ? `${doc.title} > ${headingText}`
        : doc.title;

    // Clean content for FTS (remove markdown formatting noise)
    const ftsContent = rawContent
      .replace(/^#{1,6}\s+/gm, '')     // Remove heading markers
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')  // Convert links to text
      .replace(/[*_]{1,2}([^*_]+)[*_]{1,2}/g, '$1')  // Remove bold/italic
      .replace(/`{1,3}[^`]*`{1,3}/g, '')  // Remove code blocks
      .replace(/\|/g, ' ')  // Clean table pipes
      .replace(/\s{2,}/g, ' ')
      .trim();

    const fullChunkText = `${contextPath}\n\n${ftsContent}`;

    chunks.push({
      chunkIndex: chunkIndex++,
      heading: headingText || doc.title,
      content: fullChunkText,
      chunkHash: computeHash(fullChunkText),
      contentType: doc.contentType,
    });
  }

  /**
   * Check if a heading line should trigger a HARD section break
   * Forces new chunk for pricing, features, FAQ, etc.
   */
  function isHardSectionBreak(headingText: string): boolean {
    for (const pattern of HARD_SECTION_BREAKS) {
      if (pattern.test(headingText)) {
        return true;
      }
    }
    return false;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmedLine = line.trim();
    
    // Detect headings (h1-h3 are section breaks)
    const headingMatch = trimmedLine.match(/^(#{1,3})\s+(.+)$/);
    
    if (headingMatch) {
      const headingText = headingMatch[2].trim();
      const level = headingMatch[1].length;
      const isMajorSection = isHardSectionBreak(headingText) || level <= 2;
      
      // ALWAYS flush at heading boundaries for homepage clarity
      if (currentBlock.length > 0 && (isMajorSection || currentBlock.join('\n').length > 400)) {
        flushChunk(currentHeading, currentBlock);
        currentBlock = [];
      }
      
      if (level === 1) {
        currentHeading = headingText;
        parentHeading = '';
      } else if (level === 2) {
        parentHeading = currentHeading;
        currentHeading = headingText;
      } else {
        currentHeading = headingText;
      }
      
      currentBlock.push(line);
      continue;
    }

    // FAQ Q&A pair detection - split at question if block is large enough
    const isQuestion = /^(q:|question:|faq:)/i.test(trimmedLine) || 
      /^(how (to|does)|what (is|are)|why (is|are)|can i|is there|do you|will i)/i.test(trimmedLine);
    
    if (isQuestion && currentBlock.length > 3) {
      const blockLen = currentBlock.join('\n').length;
      if (blockLen > 600) {  // Increased threshold for larger chunks
        flushChunk(currentHeading, currentBlock);
        currentBlock = [];
      }
    }

    currentBlock.push(line);

    // Size-based chunking with overlap - increased thresholds
    const currentLength = currentBlock.join('\n').length;
    if (currentLength >= MAX_CHUNK_SIZE) {
      flushChunk(currentHeading, currentBlock);

      // Preserve last few lines for context continuity (larger overlap)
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

  // Flush remaining content
  if (currentBlock.length > 0) {
    flushChunk(currentHeading, currentBlock);
  }

  // If we only have one huge chunk, try to split it intelligently
  if (chunks.length === 1 && chunks[0].content.length > MAX_CHUNK_SIZE * 1.5) {
    const singleChunk = chunks[0];
    const contentLines = singleChunk.content.split('\n');
    const newChunks: SemanticChunk[] = [];
    let subChunkIndex = 0;
    let subBlock: string[] = [];
    let subHeading = singleChunk.heading;

    for (const line of contentLines) {
      // Split on h3 or clear paragraph boundaries
      const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
      const shouldSplit = headingMatch || (subBlock.length > 5 && subBlock.join('\n').length > 800);
      
      if (shouldSplit) {
        if (subBlock.length > 0) {
          const subContent = cleanChunkContent(subBlock.join('\n'));
          if (subContent.length >= MIN_CHUNK_SIZE) {
            newChunks.push({
              chunkIndex: subChunkIndex++,
              heading: subHeading,
              content: `${doc.title} > ${subHeading}\n\n${subContent}`,
              chunkHash: computeHash(subContent),
              contentType: doc.contentType,
            });
          }
          subBlock = [];
        }
        
        if (headingMatch) {
          subHeading = headingMatch[2].trim();
        }
      }
      subBlock.push(line);
    }

    // Final sub-chunk
    if (subBlock.length > 0) {
      const subContent = cleanChunkContent(subBlock.join('\n'));
      if (subContent.length >= MIN_CHUNK_SIZE) {
        newChunks.push({
          chunkIndex: subChunkIndex,
          heading: subHeading,
          content: `${doc.title} > ${subHeading}\n\n${subContent}`,
          chunkHash: computeHash(subContent),
          contentType: doc.contentType,
        });
      }
    }

    if (newChunks.length > 1) {
      return newChunks;
    }
  }

  return chunks;
}
