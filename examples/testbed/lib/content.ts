// The app's content: structured content records from Adobe Experience Workspace, read on the server.
import { getRecord, listRecords, type Tier } from './sc';
import type { Author, Faq, Hero, Post, Product, Promo, SectionTitle } from './types';

const slugOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export async function getHero(tier: Tier): Promise<Hero | null> {
  const r = await getRecord<Omit<Hero, 'path'>>('/ridgeline/heroes/default', tier);
  return r && { ...r.data, path: r.path };
}

export async function getPromo(tier: Tier): Promise<Promo | null> {
  const r = await getRecord<Omit<Promo, 'path'>>('/ridgeline/promo-banners/default', tier);
  return r && { ...r.data, path: r.path };
}

export async function getFaq(tier: Tier): Promise<Faq | null> {
  const r = await getRecord<Omit<Faq, 'path'>>('/ridgeline/faqs/default', tier);
  return r && { ...r.data, path: r.path };
}

export async function getProducts(tier: Tier): Promise<Product[]> {
  const records = await listRecords<Omit<Product, 'path' | 'slug' | 'url'> & { productUrl: string }>('product', '/ridgeline/products', tier);
  return records.map(({ path, data: { productUrl, ...rest } }) => ({ ...rest, path, slug: slugOf(path), url: productUrl }));
}

/** Oldest first, as the blog has always listed them. */
export async function getPosts(tier: Tier): Promise<Post[]> {
  const records = await listRecords<Omit<Post, 'path' | 'slug' | 'authorId'> & { author: string }>('blog-post', '/ridgeline/blog-posts', tier);
  return records
    .map(({ path, data: { author, ...rest } }) => ({ ...rest, path, slug: slugOf(path), authorId: author }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

export async function getPost(slug: string, tier: Tier): Promise<{ post: Post; author: Author | null } | null> {
  const r = await getRecord<Omit<Post, 'path' | 'slug' | 'authorId'> & { author: string }>(`/ridgeline/blog-posts/${slug}`, tier);
  if (!r) return null;
  const { author: authorPath, ...rest } = r.data;
  const a = authorPath ? await getRecord<Omit<Author, 'path'>>(authorPath, tier) : null;
  return {
    post: { ...rest, path: r.path, slug, authorId: authorPath },
    author: a && { ...a.data, path: a.path },
  };
}

export async function getSectionTitle(name: 'home' | 'blog', tier: Tier): Promise<SectionTitle> {
  const r = await getRecord<{ productsTitle?: string; blogTitle?: string }>(`/ridgeline/section-titles/${name}`, tier);
  return {
    path: `/ridgeline/section-titles/${name}`,
    field: name === 'home' ? 'productsTitle' : 'blogTitle',
    text: (name === 'home' ? r?.data.productsTitle : r?.data.blogTitle) ?? '',
  };
}
