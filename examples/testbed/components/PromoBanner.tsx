import { scField, scRecord } from '@/lib/sc';
import type { Promo } from '@/lib/types';

export default function PromoBanner({ content: promo }: { content: Promo }) {
  return (
    <aside className={`promo promo-${promo.severity}`} role="note" {...scRecord(promo.path)}>
      <span {...scField('message', 'text', 'Message')}>{promo.message}</span>
      <a href={promo.linkUrl} {...scField('linkLabel', 'text', 'Link label')}>{promo.linkLabel}</a>
    </aside>
  );
}
