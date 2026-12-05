import Faq from '@/components/Faq';
import Hero from '@/components/Hero';
import ProductGrid from '@/components/ProductGrid';
import PromoBanner from '@/components/PromoBanner';
import { getFaq, getHero, getProducts, getPromo, getSectionTitle } from '@/lib/content';
import { tierOf } from '@/lib/sc';

export const dynamic = 'force-dynamic';

export default async function Home({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const tier = tierOf(await searchParams);
  const [hero, promo, products, faq, title] = await Promise.all([
    getHero(tier), getPromo(tier), getProducts(tier), getFaq(tier), getSectionTitle('home', tier),
  ]);
  return (
    <>
      {promo && <PromoBanner content={promo} />}
      {hero && <Hero content={hero} />}
      <ProductGrid products={products} title={title} />
      {faq && <Faq content={faq} />}
    </>
  );
}
