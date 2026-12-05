import type { Faq as FaqContent } from '@/lib/types';

const FAQ: FaqContent = {
  title: 'Questions we hear a lot',
  items: [
    {
      question: 'Do you deliver to rural routes?',
      answer: 'Yes. We deliver to every rural route and PO box in the lower 48, usually within five business days.',
    },
    {
      question: 'Can I return something I already used?',
      answer: 'If it failed doing the job it was sold for, bring it back within a year and we will replace it.',
    },
    {
      question: 'Do you price match?',
      answer: 'We match any local farm store on the same item. Show us the price at checkout.',
    },
  ],
};

export default function Faq({ content }: { content?: FaqContent | null }) {
  const faq = content ?? FAQ;
  return (
    <section className="faq">
      <h2>{faq.title}</h2>
      {faq.items.map((item) => (
        <details key={item.question}>
          <summary>{item.question}</summary>
          <p>{item.answer}</p>
        </details>
      ))}
    </section>
  );
}
