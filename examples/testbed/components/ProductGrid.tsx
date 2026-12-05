import type { Product } from '@/lib/types';

const BADGE_LABEL = { new: 'New', sale: 'Sale', bestseller: 'Best seller' } as const;

export default function ProductGrid({ products }: { products: Product[] }) {
  return (
    <section className="products">
      <h2>Spring essentials</h2>
      <ul className="product-grid">
        {products.map((p) => (
          <li key={p.slug} className="product-card">
            <a href={p.url}>
              <img src={p.image} alt={p.name} />
              {p.badge && <span className={`badge badge-${p.badge}`}>{BADGE_LABEL[p.badge]}</span>}
              <h3>{p.name}</h3>
              <p className="price">${p.price.toFixed(2)}</p>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
