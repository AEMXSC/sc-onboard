import type { Author, Post } from '@/lib/types';

const formatDate = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', {
  year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
});

export function PostCard({ post }: { post: Post }) {
  return (
    <article className="post-card">
      <a href={`/blog/${post.slug}`}>
        <img src={post.leadImage} alt="" />
        <h2>{post.title}</h2>
      </a>
      <time dateTime={post.date}>{formatDate(post.date)}</time>
      <p>{post.excerpt}</p>
    </article>
  );
}

export function PostArticle({ post, author }: { post: Post; author: Author | null }) {
  return (
    <article className="post">
      <img className="lead" src={post.leadImage} alt="" />
      <h1>{post.title}</h1>
      <time dateTime={post.date}>{formatDate(post.date)}</time>
      <div className="body" dangerouslySetInnerHTML={{ __html: post.body }} />
      {author && <AuthorCard author={author} />}
    </article>
  );
}

export function AuthorCard({ author }: { author: Author }) {
  return (
    <aside className="author">
      <img src={author.avatar} alt={author.name} />
      <div>
        <p className="author-name">{author.name}</p>
        <p>{author.bio}</p>
      </div>
    </aside>
  );
}
