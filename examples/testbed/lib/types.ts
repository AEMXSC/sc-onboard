export type Badge = 'new' | 'sale' | 'bestseller';
export type Severity = 'info' | 'warning';

export interface Hero {
  eyebrow: string;
  headline: string;
  subhead: string;
  image: string;
  imageAlt: string;
  ctaLabel: string;
  ctaUrl: string;
}

export interface Product {
  slug: string;
  name: string;
  price: number;
  image: string;
  badge?: Badge;
  url: string;
}

export interface Promo {
  message: string;
  severity: Severity;
  linkLabel: string;
  linkUrl: string;
}

export interface FaqItem {
  question: string;
  answer: string;
}

export interface Faq {
  title: string;
  items: FaqItem[];
}

export interface Author {
  id: string;
  name: string;
  bio: string;
  avatar: string;
}

export interface Post {
  slug: string;
  title: string;
  date: string;
  leadImage: string;
  excerpt: string;
  body: string;
  authorId: string;
}
