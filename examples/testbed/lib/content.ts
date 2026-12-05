// Where the app's content comes from. CONTENT_SOURCE=local (default): the data files and the copy
// hardcoded in components. CONTENT_SOURCE=cms: the mock Contentful Delivery API (app/api/cms).
import { authors as localAuthors, posts as localPosts } from '@/data/posts';
import { products as localProducts } from '@/data/products';
import { toHtml, type RtDocument } from './rich-text';
import type { Author, Faq, Hero, Post, Product, Promo } from './types';

// cms-client: as cms, but the product grid is fetched in the browser (see ClientProducts)
const SOURCE = ['cms', 'cms-client'].includes(process.env.CONTENT_SOURCE ?? '') ? 'cms' : 'local';
export const PRODUCTS_IN_BROWSER = process.env.CONTENT_SOURCE === 'cms-client';
export const BROWSER_CMS_URL = '/api/cms/spaces/ridgeline/environments/master';
const CMS_URL = process.env.CMS_URL ?? 'http://localhost:3200/api/cms/spaces/ridgeline/environments/master';
export const CMS_TOKEN = process.env.CMS_TOKEN ?? 'testbed-delivery-token';

type Link = { sys: { id: string } };
type CdaEntry = { sys: { id: string }; fields: Record<string, any> };
type CdaAsset = { sys: { id: string }; fields: { file: { url: string } } };
type CdaList = { items: CdaEntry[]; includes?: { Entry?: CdaEntry[]; Asset?: CdaAsset[] } };

async function cda(contentType: string, extra = ''): Promise<CdaList> {
  const res = await fetch(`${CMS_URL}/entries?content_type=${contentType}${extra}`, {
    headers: { Authorization: `Bearer ${CMS_TOKEN}` },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`[content] CMS ${contentType} returned HTTP ${res.status}`);
  return res.json();
}

function resolver(list: CdaList) {
  const assets = new Map((list.includes?.Asset ?? []).map((a) => [a.sys.id, `https:${a.fields.file.url}`]));
  const linked = new Map((list.includes?.Entry ?? []).map((e) => [e.sys.id, e]));
  return { asset: (l: Link) => assets.get(l.sys.id) ?? '', entry: (l: Link) => linked.get(l.sys.id) };
}

async function single<T>(contentType: string, map: (e: CdaEntry, r: ReturnType<typeof resolver>) => T): Promise<T | null> {
  const list = await cda(contentType);
  return list.items[0] ? map(list.items[0], resolver(list)) : null;
}

const toPost = (e: CdaEntry, r: ReturnType<typeof resolver>): Post => ({
  slug: e.fields.slug,
  title: e.fields.title,
  date: e.fields.date,
  leadImage: r.asset(e.fields.leadImage),
  excerpt: e.fields.excerpt,
  body: toHtml(e.fields.body as RtDocument),
  authorId: e.fields.author.sys.id,
});

/** Hero, promo and FAQ: null in local mode, where the components use their own copy. */
export async function getHero(): Promise<Hero | null> {
  if (SOURCE === 'local') return null;
  return single('hero', (e, r) => ({ ...e.fields, image: r.asset(e.fields.image) }) as Hero);
}

export async function getPromo(): Promise<Promo | null> {
  if (SOURCE === 'local') return null;
  return single('promo', (e) => e.fields as Promo);
}

export async function getFaq(): Promise<Faq | null> {
  if (SOURCE === 'local') return null;
  return single('faq', (e, r) => ({
    title: e.fields.title,
    items: (e.fields.items as Link[]).map((l) => r.entry(l)?.fields as { question: string; answer: string }),
  }));
}

export async function getProducts(): Promise<Product[]> {
  if (SOURCE === 'local') return localProducts;
  const list = await cda('product');
  const r = resolver(list);
  return list.items.map((e) => ({ ...e.fields, image: r.asset(e.fields.image) }) as Product);
}

export async function getPosts(): Promise<Post[]> {
  if (SOURCE === 'local') return localPosts;
  const list = await cda('post');
  return list.items.map((e) => toPost(e, resolver(list)));
}

export async function getPost(slug: string): Promise<{ post: Post; author: Author | null } | null> {
  if (SOURCE === 'local') {
    const post = localPosts.find((p) => p.slug === slug);
    return post ? { post, author: localAuthors.find((a) => a.id === post.authorId) ?? null } : null;
  }
  const list = await cda('post', `&fields.slug=${encodeURIComponent(slug)}`);
  const e = list.items[0];
  if (!e) return null;
  const r = resolver(list);
  const a = r.entry(e.fields.author);
  return {
    post: toPost(e, r),
    author: a ? { id: a.sys.id, name: a.fields.name, bio: a.fields.bio, avatar: r.asset(a.fields.avatar) } : null,
  };
}
