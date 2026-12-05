import { PostCard } from '@/components/Posts';
import PromoBanner from '@/components/PromoBanner';
import { getPosts, getPromo } from '@/lib/content';

export const dynamic = 'force-dynamic';

export default async function Blog() {
  const [posts, promo] = await Promise.all([getPosts(), getPromo()]);
  return (
    <>
      <PromoBanner content={promo} />
      <section className="blog">
        <h1>Field notes</h1>
        <div className="post-list">
          {posts.map((p) => <PostCard key={p.slug} post={p} />)}
        </div>
      </section>
    </>
  );
}
