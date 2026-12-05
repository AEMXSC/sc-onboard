import { scField, scRecord } from '@/lib/sc';
import type { Hero as HeroContent } from '@/lib/types';

export default function Hero({ content: hero }: { content: HeroContent }) {
  return (
    <section className="hero" {...scRecord(hero.path)}>
      <img className="hero-image" src={hero.image} alt={hero.imageAlt} {...scField('image', 'media', 'Image')} />
      <div className="hero-copy">
        <p className="eyebrow" {...scField('eyebrow', 'text', 'Eyebrow')}>{hero.eyebrow}</p>
        <h1 {...scField('headline', 'text', 'Headline')}>{hero.headline}</h1>
        <p className="subhead" {...scField('subhead', 'richtext', 'Subhead')}>{hero.subhead}</p>
        <a className="button" href={hero.ctaUrl} {...scField('ctaLabel', 'text', 'Button label')}>{hero.ctaLabel}</a>
      </div>
    </section>
  );
}
