import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { resolveRequestUser } from '@/utils/billing/api-auth';
import {
  corsHeadersFor,
  storefrontOriginFromEnv,
} from '@/utils/billing/checkout-config';
import { isPaidPlan } from '@/config/plans';
import { hashClaimToken } from '@/utils/billing/claim-token';

export const dynamic = 'force-dynamic';

function cors(req: Request) {
  return corsHeadersFor(
    req.headers.get('origin'),
    storefrontOriginFromEnv(),
    process.env.NODE_ENV !== 'production'
  );
}

export async function OPTIONS(req: Request) {
  return new NextResponse(null, { status: 204, headers: cors(req) });
}

const ERROR_STATUS: Record<string, number> = {
  invalid_token: 404,
  already_claimed: 409,
  expired: 410,
  not_paid: 409,
  email_mismatch: 403,
  unknown: 409,
};

const ERROR_MESSAGES: Record<string, string> = {
  invalid_token: 'Invalid or expired claim token',
  already_claimed: 'This checkout has already been claimed',
  expired: 'This checkout has expired. Please start a new purchase.',
  not_paid: 'Payment has not been confirmed yet. Please wait a moment and try again.',
  email_mismatch: 'Please sign in with the same email you used for checkout.',
  unknown: 'Unable to complete claim. Please contact support.',
};

export async function POST(req: Request) {
  const headers = cors(req);
  try {
    const user = await resolveRequestUser(req);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400, headers });
    }

    const { claimToken, customerEmail } = body as { claimToken?: unknown; customerEmail?: unknown };
    if (typeof claimToken !== 'string' || !claimToken) {
      return NextResponse.json({ error: 'Claim token is required' }, { status: 400, headers });
    }
    if (typeof customerEmail !== 'string' || !customerEmail) {
      return NextResponse.json({ error: 'Email is required' }, { status: 400, headers });
    }

    const normalizedEmail = customerEmail.trim().toLowerCase();

    if (!user.email || user.email.toLowerCase() !== normalizedEmail) {
      return NextResponse.json(
        { error: 'Please sign in with the same email you used for checkout.' },
        { status: 403, headers }
      );
    }

    const tokenHash = hashClaimToken(claimToken);

    const { data, error } = await supabaseAdmin.rpc('claim_checkout_attempt', {
      p_token_hash: tokenHash,
      p_email: normalizedEmail,
      p_user_id: user.id,
    });

    if (error) {
      console.error('[CLAIM] RPC error:', error.message);
      return NextResponse.json(
        { error: 'Unable to complete claim. Please contact support.' },
        { status: 500, headers }
      );
    }

    const result = data as { ok: boolean; error?: string; plan?: string; billing_cycle?: string; current_period_end?: string | null };

    if (!result.ok) {
      const code = result.error || 'unknown';
      const status = ERROR_STATUS[code] || 500;
      const message = ERROR_MESSAGES[code] || ERROR_MESSAGES.unknown;
      return NextResponse.json({ error: message }, { status, headers });
    }

    if (!isPaidPlan(result.plan || '')) {
      console.error('[CLAIM] RPC returned non-purchasable plan:', result.plan);
      return NextResponse.json({ error: 'Invalid plan configuration' }, { status: 500, headers });
    }

    return NextResponse.json(
      {
        claimed: true,
        subscription: {
          plan: result.plan,
          status: 'active',
          current_period_end: result.current_period_end || null,
        },
      },
      { headers }
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[CLAIM_ERROR]:', msg);
    return NextResponse.json({ error: 'Unable to complete claim. Please contact support.' }, { status: 500, headers });
  }
}
