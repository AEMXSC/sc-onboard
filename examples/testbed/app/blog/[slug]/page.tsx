import { notFound } from 'next/navigation';
import { PostArticle } from '@/components/Posts';
import { getPost } from '@/lib/content';
import { tierOf } from '@/lib/sc';

export const dynamic = 'force-dynamic';

export default async function PostPage({ params, searchParams }: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const found = await getPost(slug, tierOf(await searchParams));
  if (!found) notFound();
  return <PostArticle post={found.post} author={found.author} />;
}
