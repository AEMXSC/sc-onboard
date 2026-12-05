import type { Promo } from '@/lib/types';

const PROMO: Promo = {
  message: 'Free delivery on orders over $75 through May 31.',
  severity: 'info',
  linkLabel: 'See details',
  linkUrl: 'https://ridgeline.example/delivery',
};

export default function PromoBanner({ content }: { content?: Promo | null }) {
  const promo = content ?? PROMO;
  return (
    <aside className={`promo promo-${promo.severity}`} role="note">
      <span>{promo.message}</span>
      <a href={promo.linkUrl}>{promo.linkLabel}</a>
    </aside>
  );
}
