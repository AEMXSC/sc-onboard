import ClientProducts from '@/components/ClientProducts';
import Faq from '@/components/Faq';
import Hero from '@/components/Hero';
import ProductGrid from '@/components/ProductGrid';
import PromoBanner from '@/components/PromoBanner';
import {
  BROWSER_CMS_URL, CMS_TOKEN, PRODUCTS_IN_BROWSER, getFaq, getHero, getProducts, getPromo,
} from '@/lib/content';

export const dynamic = 'force-dynamic';

export default async function Home() {
  const [hero, promo, products, faq] = await Promise.all([
    getHero(), getPromo(), PRODUCTS_IN_BROWSER ? Promise.resolve([]) : getProducts(), getFaq(),
  ]);
  return (
    <>
      <PromoBanner content={promo} />
      <Hero content={hero} />
      {PRODUCTS_IN_BROWSER ? <ClientProducts cmsUrl={BROWSER_CMS_URL} token={CMS_TOKEN} /> : <ProductGrid products={products} />}
      <Faq content={faq} />
    </>
  );
}
