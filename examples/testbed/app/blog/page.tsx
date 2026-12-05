import { PostCard } from '@/components/Posts';
import PromoBanner from '@/components/PromoBanner';
import { getPosts, getPromo, getSectionTitle } from '@/lib/content';
import { scField, scRecord, tierOf } from '@/lib/sc';

export const dynamic = 'force-dynamic';

export default async function Blog({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const tier = tierOf(await searchParams);
  const [posts, promo, title] = await Promise.all([getPosts(tier), getPromo(tier), getSectionTitle('blog', tier)]);
  return (
    <>
      {promo && <PromoBanner content={promo} />}
      <section className="blog" {...scRecord(title.path)}>
        <h1 {...scField(title.field, 'text', 'Title')}>{title.text}</h1>
        <div className="post-list">
          {posts.map((p) => <PostCard key={p.slug} post={p} />)}
        </div>
      </section>
    </>
  );
}
