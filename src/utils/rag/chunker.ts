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
const MAX_CHUNK_SIZE = 1400;
const MIN_CHUNK_SIZE = 200;   // sections below this are MERGED, never dropped
const CHUNK_OVERLAP = 220;

// Navigation/boilerplate noise. Deliberately narrow: headings like "Privacy
// Policy" or "Contact Us" are real content — only banner/UI chrome is noise.
const NOISE_PATTERNS = [
  /^skip to (main )?(content|navigation)/i,
  /^(cookie (settings|preferences)|accept (all )?cookies|we use cookies|this site uses cookies)/i,
  /^(copyright|&copy;|\(c\)|all rights reserved|powered by|made with)\b|^©/i,
  /^follow us on\b/i,
  /^(share (this)?( page)? on|newsletter subscribe|subscribe to (our )?newsletter)\b/i,
  /(?:^|\s)read more(?:$|\s)/i,
  /^search (this site|for)\b/i,
];

// Metadata header lines injected by the normalizer — these fields live in
// dedicated DB columns (page_title, source_url, ...), so strip them from chunks.
const METADATA_LINE = /^(TITLE|URL|CANONICAL|TYPE|SOURCE|DESCRIPTION):\s/i;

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
];

/**
 * Check if text is noise (navigation, footer, etc.)
 */
function isNoiseLine(line: string): boolean {
  const trimmed = line.trim().toLowerCase();
  if (trimmed.length === 0) return false;        // keep blank lines (paragraph structure)
  if (trimmed.length < 3) return true;           // stray single characters
  if (/^[-*_]{3,}$/.test(trimmed)) return true;   // bare horizontal rule
  return NOISE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Clean chunk content. Markdown structure is PRESERVED (headings, tables,
 * lists, bold) so pricing tables and feature lists stay usable. Only link
 * targets are stripped so the LLM cannot echo URLs that fail source integrity.
 */
function cleanChunkContent(content: string): string {
  return content
    .split('\n')
    .filter((line) => !isNoiseLine(line) && !METADATA_LINE.test(line))
    .map((line) => line.replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface Block {
  heading: string;
  path: string;
  sectionKey: string;
  text: string;
  startsHardSection: boolean;
}

/**
 * Splits normalized document into structural semantic chunks.
 *
 * - Hard section boundaries keep pricing/features/FAQ etc. in separate chunks
 * - Markdown (tables, lists, headings) is preserved in stored content
 * - Sections under MIN_CHUNK_SIZE are merged with neighbours instead of dropped
 * - h3 subsections keep their parent section in the heading context path
 */
export function chunkDocument(doc: NormalizedDocument): SemanticChunk[] {
  const lines = doc.normalizedMarkdown.split('\n');
  const blocks: Block[] = [];

  let sectionHeading = doc.title;
  let subHeading = '';
  let currentBlock: string[] = [];
  let pendingHardStart = false;

  const buildPath = (): string => {
    const parts: string[] = [doc.title];
    const seen = new Set([doc.title.toLowerCase()]);
    for (const h of [sectionHeading, subHeading]) {
      if (!h) continue;
      const key = h.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      parts.push(h);
    }
    return parts.join(' > ');
  };

  // NOTE: does not clear `currentBlock` — callers manage it (overlap logic needs it)
  function flushBlock() {
    if (currentBlock.length === 0) return;
    const cleaned = cleanChunkContent(currentBlock.join('\n'));
    if (!cleaned) return;

    const displayHeading = subHeading || sectionHeading || doc.title;
    blocks.push({
      heading: displayHeading,
      path: buildPath(),
      sectionKey: (sectionHeading || doc.title).toLowerCase(),
      text: cleaned,
      startsHardSection: pendingHardStart,
    });
    // The hard-section marker belongs to the FIRST block after the boundary;
    // a second flush inside the same section must not inherit it.
    pendingHardStart = false;
  }

  for (const line of lines) {
    const trimmedLine = line.trim();

    if (METADATA_LINE.test(trimmedLine)) continue;

    // Detect headings (h1-h3 are section boundaries)
    const headingMatch = trimmedLine.match(/^(#{1,3})\s+(.+)$/);

    if (headingMatch) {
      const headingText = headingMatch[2].trim();
      const level = headingMatch[1].length;
      const isHard = HARD_SECTION_BREAKS.some((p) => p.test(headingText));
      const isMajor = isHard || level <= 2;

      // Keep tiny heading-only stubs attached to their following body; the
      // merge pass below cannot re-join them once they become their own block.
      const blockLen = currentBlock.join('\n').length;
      if (currentBlock.length > 0 && (blockLen >= MAX_CHUNK_SIZE || ((isMajor || blockLen > 400) && blockLen >= 120))) {
        flushBlock();
        currentBlock = [];
      }
      if (isHard) pendingHardStart = true;

      if (level <= 2) {
        sectionHeading = headingText;
        subHeading = '';
      } else {
        subHeading = headingText;
      }

      currentBlock.push(line);
      continue;
    }

    // FAQ Q&A pair detection - split at question if block is large enough
    const isQuestion = /^(q:|question:|faq:)/i.test(trimmedLine) ||
      /^(how (to|does)|what (is|are)|why (is|are)|can i|is there|do you|will i)/i.test(trimmedLine);

    if (isQuestion && currentBlock.length > 3 && currentBlock.join('\n').length > 600) {
      flushBlock();
      currentBlock = [];
    }

    currentBlock.push(line);

    if (currentBlock.join('\n').length >= MAX_CHUNK_SIZE) {
      flushBlock();

      // Compute overlap from the block that was just emitted, then start fresh.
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
  flushBlock();

  // Merge pass: small sections join a sibling under the same parent section
  // instead of being silently dropped (the old behavior lost pricing/FAQ rows).
  const MAX_MERGED_SIZE = Math.floor(MAX_CHUNK_SIZE * 1.2);
  const merged: Block[] = [];
  for (const block of blocks) {
    const prev = merged[merged.length - 1];
    if (
      block.text.length < MIN_CHUNK_SIZE &&
      prev &&
      !block.startsHardSection &&
      prev.sectionKey === block.sectionKey &&
      prev.text.length + block.text.length <= MAX_MERGED_SIZE
    ) {
      prev.text = `${prev.text}\n\n${block.text}`;
      continue;
    }
    merged.push(block);
  }

  return merged.map((block, idx) => {
    const content = `${block.path}\n\n${block.text}`;
    return {
      chunkIndex: idx,
      heading: block.heading || doc.title,
      content,
      chunkHash: computeHash(content),
      contentType: doc.contentType,
    };
  });
}
