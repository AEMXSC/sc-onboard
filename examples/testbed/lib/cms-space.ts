// The mock CMS's space: Contentful Delivery API shapes (content types, entries, linked assets),
// built from the same content the app hardcodes, so both sources render the same page.
import { authors, posts } from '@/data/posts';
import { products } from '@/data/products';
import { toDocument } from './rich-text';

type Field = {
  id: string; name: string; type: string; required: boolean; localized: false;
  validations?: object[]; linkType?: string; items?: object;
};
const f = (id: string, name: string, type: string, extra: Partial<Field> = {}): Field => ({
  id, name, type, required: false, localized: false, ...extra,
});
const ct = (id: string, name: string, displayField: string, fields: Field[]) => ({
  sys: { id, type: 'ContentType' }, name, displayField, description: '', fields,
});

export const contentTypes = [
  ct('hero', 'Hero', 'headline', [
    f('eyebrow', 'Eyebrow', 'Symbol'), f('headline', 'Headline', 'Symbol', { required: true }),
    f('subhead', 'Subhead', 'Text'), f('image', 'Image', 'Link', { linkType: 'Asset' }),
    f('imageAlt', 'Image alt text', 'Symbol'), f('ctaLabel', 'CTA label', 'Symbol'),
    f('ctaUrl', 'CTA URL', 'Symbol', { validations: [{ regexp: { pattern: '^https?://' } }] }),
  ]),
  ct('promo', 'Promo banner', 'message', [
    f('message', 'Message', 'Symbol', { required: true }),
    f('severity', 'Severity', 'Symbol', { validations: [{ in: ['info', 'warning'] }] }),
    f('linkLabel', 'Link label', 'Symbol'),
    f('linkUrl', 'Link URL', 'Symbol', { validations: [{ regexp: { pattern: '^https?://' } }] }),
  ]),
  ct('faqItem', 'FAQ item', 'question', [
    f('question', 'Question', 'Symbol', { required: true }), f('answer', 'Answer', 'Text'),
  ]),
  ct('faq', 'FAQ', 'title', [
    f('title', 'Title', 'Symbol'),
    f('items', 'Items', 'Array', { items: { type: 'Link', linkType: 'Entry', validations: [{ linkContentType: ['faqItem'] }] } }),
  ]),
  ct('product', 'Product', 'name', [
    f('name', 'Name', 'Symbol', { required: true }), f('slug', 'Slug', 'Symbol'),
    f('price', 'Price', 'Number'), f('image', 'Image', 'Link', { linkType: 'Asset' }),
    f('badge', 'Badge', 'Symbol', { validations: [{ in: ['new', 'sale', 'bestseller'] }] }),
    f('url', 'Product URL', 'Symbol', { validations: [{ regexp: { pattern: '^https?://' } }] }),
  ]),
  ct('author', 'Author', 'name', [
    f('name', 'Name', 'Symbol', { required: true }), f('bio', 'Bio', 'Text'),
    f('avatar', 'Avatar', 'Link', { linkType: 'Asset' }),
  ]),
  ct('post', 'Blog post', 'title', [
    f('title', 'Title', 'Symbol', { required: true }), f('slug', 'Slug', 'Symbol'),
    f('date', 'Date', 'Date'), f('leadImage', 'Lead image', 'Link', { linkType: 'Asset' }),
    f('excerpt', 'Excerpt', 'Text'), f('body', 'Body', 'RichText'),
    f('author', 'Author', 'Link', { linkType: 'Entry', validations: [{ linkContentType: ['author'] }] }),
  ]),
];

type Entry = { sys: { id: string; type: 'Entry'; contentType: { sys: { id: string } } }; fields: Record<string, unknown> };
type Asset = { sys: { id: string; type: 'Asset' }; fields: { title: string; file: { url: string; contentType: string } } };

const assets: Asset[] = [];
/** A linked asset, with the protocol-relative URL Contentful serves. */
function asset(url: string, title: string) {
  const id = `asset-${assets.length + 1}`;
  assets.push({ sys: { id, type: 'Asset' }, fields: { title, file: { url: url.replace(/^https:/, ''), contentType: 'image/jpeg' } } });
  return { sys: { type: 'Link', linkType: 'Asset', id } };
}
const link = (id: string) => ({ sys: { type: 'Link', linkType: 'Entry', id } });
const entry = (type: string, id: string, fields: Record<string, unknown>): Entry => ({
  sys: { id, type: 'Entry', contentType: { sys: { id: type } } }, fields,
});

const faqItems = [
  ['Do you deliver to rural routes?', 'Yes. We deliver to every rural route and PO box in the lower 48, usually within five business days.'],
  ['Can I return something I already used?', 'If it failed doing the job it was sold for, bring it back within a year and we will replace it.'],
  ['Do you price match?', 'We match any local farm store on the same item. Show us the price at checkout.'],
].map(([question, answer], i) => entry('faqItem', `faq-item-${i + 1}`, { question, answer }));

export const entries: Entry[] = [
  entry('hero', 'home-hero', {
    eyebrow: 'Spring on the land',
    headline: 'Built for the work you actually do',
    subhead: 'Fencing, feed, tools and garden gear that hold up season after season. Picked by people who use it.',
    image: asset('https://picsum.photos/seed/ridgeline-hero/1600/700', 'Barn at sunrise'),
    imageAlt: 'A red barn at the edge of a green pasture at sunrise',
    ctaLabel: 'Shop spring essentials',
    ctaUrl: 'https://ridgeline.example/shop/spring',
  }),
  entry('promo', 'free-delivery', {
    message: 'Free delivery on orders over $75 through May 31.',
    severity: 'info',
    linkLabel: 'See details',
    linkUrl: 'https://ridgeline.example/delivery',
  }),
  ...faqItems,
  entry('faq', 'home-faq', { title: 'Questions we hear a lot', items: faqItems.map((e) => link(e.sys.id)) }),
  ...products.map((p) => entry('product', p.slug, {
    name: p.name, slug: p.slug, price: p.price, image: asset(p.image, p.name),
    ...(p.badge ? { badge: p.badge } : {}), url: p.url,
  })),
  ...authors.map((a) => entry('author', a.id, { name: a.name, bio: a.bio, avatar: asset(a.avatar, a.name) })),
  ...posts.map((p) => entry('post', p.slug, {
    title: p.title, slug: p.slug, date: p.date, leadImage: asset(p.leadImage, p.title),
    excerpt: p.excerpt, body: toDocument(p.body), author: link(p.authorId),
  })),
];

export const assetList = assets;
