import { randomBytes, createHash } from 'crypto';

export function generateClaimToken(): string {
  return randomBytes(32).toString('hex');
}

export function hashClaimToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
