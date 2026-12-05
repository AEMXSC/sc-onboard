import { scField, scRecord } from '@/lib/sc';
import type { Faq as FaqContent } from '@/lib/types';

export default function Faq({ content: faq }: { content: FaqContent }) {
  return (
    <section className="faq" {...scRecord(faq.path)}>
      <h2 {...scField('title', 'text', 'Title')}>{faq.title}</h2>
      {faq.items.map((item, i) => (
        <details key={item.question}>
          <summary {...scField(`items/${i}/question`, 'text', 'Question')}>{item.question}</summary>
          <p {...scField(`items/${i}/answer`, 'richtext', 'Answer')}>{item.answer}</p>
        </details>
      ))}
    </section>
  );
}
