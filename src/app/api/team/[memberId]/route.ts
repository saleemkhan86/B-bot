import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { generateMemberPassword } from '@/utils/password';
import { isMissingRelation, type TeamMemberRow } from '@/utils/access';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ memberId: string }>;
}

/**
 * DELETE /api/team/[memberId] — revoke a team member's access.
 * Owner-only; the owner is verified against the membership row in the database.
 */
export async function DELETE(_req: NextRequest, { params }: RouteParams) {
  try {
    const { memberId } = await params;

    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { data: memberRow, error: memberErr } = await supabaseAdmin
      .from('team_members')
      .select('*')
      .eq('id', memberId)
      .maybeSingle();

    if (memberErr) {
      if (isMissingRelation(memberErr)) {
        return NextResponse.json({ error: 'Team members are not set up yet. Apply the 20261007_team_members migration.' }, { status: 503 });
      }
      return NextResponse.json({ error: memberErr.message }, { status: 500 });
    }
    if (!memberRow) {
      return NextResponse.json({ error: 'Team member not found' }, { status: 404 });
    }

    const member = memberRow as TeamMemberRow;

    // Only the owner of THIS workspace may revoke — never trust client input.
    if (member.owner_id !== user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (member.status !== 'revoked') {
      const { error: updateErr } = await supabaseAdmin
        .from('team_members')
        .update({ status: 'revoked' })
        .eq('id', member.id);

      if (updateErr) {
        return NextResponse.json({ error: updateErr.message }, { status: 500 });
      }

      // Revoke auth sessions for dedicated agent accounts. Accounts that own
      // bots or hold memberships in other workspaces are left sign-in capable;
      // their access to THIS workspace is already revoked by the status flip
      // (enforced server-side on every request).
      const { count: ownBots } = await supabaseAdmin
        .from('bots')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', member.user_id);

      const { data: otherMemberships } = await supabaseAdmin
        .from('team_members')
        .select('id')
        .eq('user_id', member.user_id)
        .neq('owner_id', user.id)
        .in('status', ['pending', 'accepted'])
        .limit(1);

      if (!ownBots && !otherMemberships?.length) {
        // Also destroy the shared credential: a revoked member who kept the
        // password could otherwise re-sign-in on any future route that trusts
        // the auth account. Random value, never shown to anyone.
        const { error: banErr } = await supabaseAdmin.auth.admin.updateUserById(member.user_id, {
          ban_duration: '876600h',
          password: generateMemberPassword(),
        });
        if (banErr) {
          // Non-fatal: membership revocation already removes all data access.
          console.error('[team] failed to revoke member auth user (code=%s)', banErr.code ?? 'unknown');
        }
      }
    }

    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error revoking team member';
    console.error('[team] revoke error:', msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
