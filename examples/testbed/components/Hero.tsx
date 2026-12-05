import type { Hero as HeroContent } from '@/lib/types';

const HERO: HeroContent = {
  eyebrow: 'Spring on the land',
  headline: 'Built for the work you actually do',
  subhead: 'Fencing, feed, tools and garden gear that hold up season after season. Picked by people who use it.',
  image: 'https://picsum.photos/seed/ridgeline-hero/1600/700',
  imageAlt: 'A red barn at the edge of a green pasture at sunrise',
  ctaLabel: 'Shop spring essentials',
  ctaUrl: 'https://ridgeline.example/shop/spring',
};

export default function Hero({ content }: { content?: HeroContent | null }) {
  const hero = content ?? HERO;
  return (
    <section className="hero">
      <img className="hero-image" src={hero.image} alt={hero.imageAlt} />
      <div className="hero-copy">
        <p className="eyebrow">{hero.eyebrow}</p>
        <h1>{hero.headline}</h1>
        <p className="subhead">{hero.subhead}</p>
        <a className="button" href={hero.ctaUrl}>{hero.ctaLabel}</a>
      </div>
    </section>
  );
}
