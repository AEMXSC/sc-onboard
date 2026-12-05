export type Badge = 'new' | 'sale' | 'bestseller';
export type Severity = 'info' | 'warning';

export interface Hero {
  path: string;
  eyebrow: string;
  headline: string;
  subhead: string;
  image: string;
  imageAlt: string;
  ctaLabel: string;
  ctaUrl: string;
}

export interface Product {
  path: string;
  slug: string;
  name: string;
  price: number;
  image: string;
  badge?: Badge;
  url: string;
}

export interface Promo {
  path: string;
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
  path: string;
  title: string;
  items: FaqItem[];
}

export interface SectionTitle {
  path: string;
  field: 'productsTitle' | 'blogTitle';
  text: string;
}

export interface Author {
  path: string;
  name: string;
  bio: string;
  avatar: string;
}

export interface Post {
  path: string;
  slug: string;
  title: string;
  date: string;
  leadImage: string;
  excerpt: string;
  body: string;
  authorId: string;
}
