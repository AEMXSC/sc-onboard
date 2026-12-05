import { scField, scRecord } from '@/lib/sc';
import type { Product, SectionTitle } from '@/lib/types';

const BADGE_LABEL = { new: 'New', sale: 'Sale', bestseller: 'Best seller' } as const;

export default function ProductGrid({ products, title }: { products: Product[]; title: SectionTitle }) {
  return (
    <section className="products" {...scRecord(title.path)}>
      <h2 {...scField(title.field, 'text', 'Title')}>{title.text}</h2>
      <ul className="product-grid">
        {products.map((p) => (
          <li key={p.slug} className="product-card" {...scRecord(p.path)}>
            <a href={p.url}>
              <img src={p.image} alt={p.name} {...scField('image', 'media', 'Image')} />
              {p.badge && <span className={`badge badge-${p.badge}`}>{BADGE_LABEL[p.badge]}</span>}
              <h3 {...scField('name', 'text', 'Name')}>{p.name}</h3>
              <p className="price">${p.price.toFixed(2)}</p>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
