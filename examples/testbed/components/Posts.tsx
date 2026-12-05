import { scField, scRecord } from '@/lib/sc';
import type { Author, Post } from '@/lib/types';

const formatDate = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', {
  year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
});

export function PostCard({ post }: { post: Post }) {
  return (
    <article className="post-card" {...scRecord(post.path)}>
      <a href={`/blog/${post.slug}`}>
        <img src={post.leadImage} alt="" {...scField('leadImage', 'media', 'Lead image')} />
        <h2 {...scField('title', 'text', 'Title')}>{post.title}</h2>
      </a>
      <time dateTime={post.date}>{formatDate(post.date)}</time>
      <p {...scField('excerpt', 'richtext', 'Excerpt')}>{post.excerpt}</p>
    </article>
  );
}

export function PostArticle({ post, author }: { post: Post; author: Author | null }) {
  return (
    <article className="post" {...scRecord(post.path)}>
      <img className="lead" src={post.leadImage} alt="" {...scField('leadImage', 'media', 'Lead image')} />
      <h1 {...scField('title', 'text', 'Title')}>{post.title}</h1>
      <time dateTime={post.date}>{formatDate(post.date)}</time>
      <div className="body" {...scField('body', 'richtext', 'Body')} dangerouslySetInnerHTML={{ __html: post.body }} />
      {author && <AuthorCard author={author} />}
    </article>
  );
}

export function AuthorCard({ author }: { author: Author }) {
  return (
    <aside className="author" {...scRecord(author.path)}>
      <img src={author.avatar} alt={author.name} {...scField('avatar', 'media', 'Avatar')} />
      <div>
        <p className="author-name" {...scField('name', 'text', 'Name')}>{author.name}</p>
        <p {...scField('bio', 'richtext', 'Bio')}>{author.bio}</p>
      </div>
    </aside>
  );
}
