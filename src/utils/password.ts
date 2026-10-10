import { randomInt } from 'node:crypto';

// Unambiguous alphabet: no l/I/1/O/0 so a password read aloud or copied from a
// screenshot stays usable.
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnpqrstuvwxyz';
const DIGIT = '23456789';
const SYMBOL = '!@#$%&*+-=?';

const SETS = [UPPER, LOWER, DIGIT, SYMBOL];

function pick(alphabet: string): string {
  return alphabet[randomInt(alphabet.length)];
}

/**
 * Generate a member credential: 18 characters, guaranteed to contain at least
 * one of each class. Never store or log the return value — hand it to the
 * caller once and drop it.
 */
export function generateMemberPassword(length = 18): string {
  const min = SETS.length;
  const size = Math.max(length, min);
  const chars: string[] = SETS.map(pick);
  const all = SETS.join('');
  while (chars.length < size) chars.push(pick(all));

  // Fisher-Yates so the guaranteed characters are not always leading.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}
