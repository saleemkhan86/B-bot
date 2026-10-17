import { redirect } from 'next/navigation';
import { createClient } from '@/utils/supabase/server';
import { fetchUserPlanTier } from '@/utils/billing/entitlements';
import { isPaidPlan } from '@/config/plans';
import PageClient from './page-client';

const STOREFRONT_ORIGIN =
  process.env.NEXT_PUBLIC_STOREFRONT_URL || 'https://bbot.fawzxenon.com';

export default async function Home() {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect('/login');
  }

  let planTier: string;
  try {
    planTier = await fetchUserPlanTier(supabase, user.id, 'free');
  } catch {
    // Fail closed: if the subscriptions table is unreadable, deny dashboard
    // access rather than silently granting it.
    redirect(`${STOREFRONT_ORIGIN}/pricing`);
  }

  if (!isPaidPlan(planTier)) {
    redirect(`${STOREFRONT_ORIGIN}/pricing`);
  }

  return <PageClient />;
}
