import { supabaseAdmin } from '@/utils/supabase/admin';

export type AccessRole = 'owner' | 'agent';

export interface TeamMemberRow {
  id: string;
  owner_id: string;
  user_id: string;
  email: string;
  role: 'agent';
  status: 'pending' | 'accepted' | 'revoked';
  invited_at: string;
  accepted_at: string | null;
}

export interface BotRow {
  id: string;
  user_id: string;
  [key: string]: unknown;
}

export interface BotAccess {
  bot: BotRow;
  role: AccessRole;
  ownerId: string;
}

// A membership grants access until explicitly revoked. 'pending' is safe
// because a session for that user_id can only exist after the invitee proved
// email ownership via the invite/magic link.
export const ACTIVE_MEMBER_STATUSES = ['pending', 'accepted'] as const;

// Missing relation — team_members migration not applied yet. Postgres reports
// 42P01; PostgREST surfaces it as PGRST205. Degrade to "no memberships" so
// existing owner flows keep working before the migration is applied.
export function isMissingRelation(error: { code?: string } | null | undefined): boolean {
  return error?.code === '42P01' || error?.code === 'PGRST205';
}

export async function getActiveMemberships(userId: string): Promise<TeamMemberRow[]> {
  const { data, error } = await supabaseAdmin
    .from('team_members')
    .select('*')
    .eq('user_id', userId)
    .in('status', [...ACTIVE_MEMBER_STATUSES]);

  if (error) {
    if (isMissingRelation(error)) return [];
    throw error;
  }
  return (data ?? []) as TeamMemberRow[];
}

/**
 * Server-side bot access resolution. The bot's owner is always derived from
 * the database — never from client input. Returns null when the bot does not
 * exist or the user has no access to it.
 */
export async function resolveBotAccess(botId: string, userId: string): Promise<BotAccess | null> {
  const { data: bot, error: botErr } = await supabaseAdmin
    .from('bots')
    .select('*')
    .eq('id', botId)
    .maybeSingle();

  if (botErr) throw botErr;
  if (!bot) return null;

  if (bot.user_id === userId) {
    return { bot: bot as BotRow, role: 'owner', ownerId: bot.user_id };
  }

  const { data: membership, error: memberErr } = await supabaseAdmin
    .from('team_members')
    .select('id, status')
    .eq('user_id', userId)
    .eq('owner_id', bot.user_id)
    .in('status', [...ACTIVE_MEMBER_STATUSES])
    .maybeSingle();

  if (memberErr) {
    if (isMissingRelation(memberErr)) return null;
    throw memberErr;
  }
  if (membership) {
    return { bot: bot as BotRow, role: 'agent', ownerId: bot.user_id };
  }
  return null;
}

/** Owner IDs whose workspaces the user may see: their own + active memberships. */
export async function getAccessibleOwnerIds(userId: string): Promise<string[]> {
  const memberships = await getActiveMemberships(userId);
  const ownerIds = new Set<string>([userId]);
  for (const m of memberships) ownerIds.add(m.owner_id);
  return [...ownerIds];
}
