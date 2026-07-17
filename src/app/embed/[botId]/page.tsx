import type { Metadata } from 'next';
import EmbedPageClient from '../EmbedPageClient';

export async function generateStaticParams() {
  return [{ botId: 'fallback' }];
}

export const metadata: Metadata = {
  title: 'B.bot Chat',
  description: 'AI-powered chat assistant',
};

export default async function EmbedPage({
  params,
}: {
  params: Promise<{ botId: string }>;
}) {
  const { botId } = await params;

  return <EmbedPageClient botId={botId} />;
}
