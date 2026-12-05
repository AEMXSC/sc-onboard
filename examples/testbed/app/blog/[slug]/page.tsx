import { notFound } from 'next/navigation';
import { PostArticle } from '@/components/Posts';
import { getPost } from '@/lib/content';

export const dynamic = 'force-dynamic';

export default async function PostPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const found = await getPost(slug);
  if (!found) notFound();
  return <PostArticle post={found.post} author={found.author} />;
}
