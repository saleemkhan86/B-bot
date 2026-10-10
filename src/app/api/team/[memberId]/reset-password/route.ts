import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { rateLimit } from '@/utils/rateLimit';
import { generateMemberPassword } from '@/utils/password';
import { isMissingRelation, type TeamMemberRow } from '@/utils/access';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ memberId: string }>;
}

/**
 * POST /api/team/[memberId]/reset-password — rotate a member's credential.
 * Owner-only; the new password is returned once and never stored or logged.
 */
export async function POST(_req: NextRequest, { params }: RouteParams) {
  try {
    const { memberId } = await params;

    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const ip = _req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    if (!rateLimit(`team-reset:owner:${user.id}`, 20, 60 * 60 * 1000)) {
      return NextResponse.json({ error: 'Too many password resets. Please try again later.' }, { status: 429 });
    }
    if (!rateLimit(`team-reset:ip:${ip}`, 30, 60 * 60 * 1000)) {
      return NextResponse.json({ error: 'Too many password resets. Please try again later.' }, { status: 429 });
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

    // The workspace owner is derived from the membership row, never from input.
    if (member.owner_id !== user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    if (member.status === 'revoked') {
      return NextResponse.json(
        { error: 'This member has been removed. Invite them again to issue a new credential.' },
        { status: 409 }
      );
    }

    const password = generateMemberPassword();

    const { error: pwErr } = await supabaseAdmin.auth.admin.updateUserById(member.user_id, {
      password,
      email_confirm: true,
    });
    if (pwErr) {
      console.error('[team] password reset failed (code=%s)', pwErr.code ?? 'unknown');
      return NextResponse.json({ error: 'Failed to reset the password. Please try again.' }, { status: 502 });
    }

    // A legacy email-invite row is still 'pending'. Now that it has a working
    // credential, record it as accepted so the status reflects reality.
    if (member.status === 'pending') {
      const { error: statusErr } = await supabaseAdmin
        .from('team_members')
        .update({ status: 'accepted', accepted_at: new Date().toISOString() })
        .eq('id', member.id);
      if (statusErr) {
        console.error('[team] failed to mark membership accepted:', statusErr.message);
      } else {
        member.status = 'accepted';
      }
    }

    // Returned once, never persisted, never logged.
    return NextResponse.json({ member, password });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error resetting password';
    console.error('[team] reset error:', msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
