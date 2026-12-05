'use client';

// CONTENT_SOURCE=cms-client: the product grid is fetched from the CMS in the browser, the way
// tractorsupply.com renders its Content Fragments. Crawlers that don't run JavaScript see none of it.
import { useEffect, useState } from 'react';
import type { Product } from '@/lib/types';
import ProductGrid from './ProductGrid';

type Cda = {
  items: { fields: Record<string, any> }[];
  includes?: { Asset?: { sys: { id: string }; fields: { file: { url: string } } }[] };
};

export default function ClientProducts({ cmsUrl, token }: { cmsUrl: string; token: string }) {
  const [products, setProducts] = useState<Product[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    fetch(`${cmsUrl}/entries?content_type=product`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: Cda) => {
        const assets = new Map((d.includes?.Asset ?? []).map((a) => [a.sys.id, `https:${a.fields.file.url}`]));
        setProducts(d.items.map((e) => ({ ...e.fields, image: assets.get(e.fields.image.sys.id) ?? '' }) as Product));
      })
      .catch(() => setFailed(true));
  }, [cmsUrl, token]);
  if (failed) return <p className="products">Products are unavailable right now.</p>;
  if (!products) return <p className="products">Loading products…</p>;
  return <ProductGrid products={products} />;
}
