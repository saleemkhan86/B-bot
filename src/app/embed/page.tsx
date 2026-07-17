import EmbedPageClient from './EmbedPageClient';

interface PageProps {
  searchParams: Promise<{ botId?: string }>;
}

export default async function EmbedPage({ searchParams }: PageProps) {
  const resolvedParams = await searchParams;
  const botId = resolvedParams.botId || 'fallback';

  return <EmbedPageClient botId={botId} />;
}
