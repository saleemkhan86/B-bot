import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ botId: string }>;
}

export async function GET(req: NextRequest, { params }: RouteParams) {
  try {
    const { botId } = await params;
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Verify bot ownership
    const { data: bot, error: botErr } = await supabase
      .from('bots')
      .select('id')
      .eq('id', botId)
      .eq('user_id', user.id)
      .single();

    if (botErr || !bot) {
      return NextResponse.json({ error: 'Bot not found' }, { status: 404 });
    }

    // Query public.leads
    const { data: leads, error: leadsErr } = await supabaseAdmin
      .from('leads')
      .select('*')
      .eq('bot_id', botId)
      .order('created_at', { ascending: false });

    if (leadsErr) {
      return NextResponse.json({ error: leadsErr.message }, { status: 500 });
    }

    return NextResponse.json({ leads: leads || [] });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error fetching leads';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest, { params }: RouteParams) {
  try {
    const { botId } = await params;
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Verify bot ownership
    const { data: bot, error: botErr } = await supabase
      .from('bots')
      .select('id')
      .eq('id', botId)
      .eq('user_id', user.id)
      .single();

    if (botErr || !bot) {
      return NextResponse.json({ error: 'Bot not found' }, { status: 404 });
    }

    const body = await req.json();
    const { leadId, status } = body;

    if (!leadId || !status) {
      return NextResponse.json({ error: 'Missing leadId or status' }, { status: 400 });
    }

    // Update status in leads table
    const { data: updatedLead, error: updateErr } = await supabaseAdmin
      .from('leads')
      .update({ status })
      .eq('id', leadId)
      .eq('bot_id', botId)
      .select()
      .single();

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 500 });
    }

    return NextResponse.json({ success: true, lead: updatedLead });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error updating lead';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
