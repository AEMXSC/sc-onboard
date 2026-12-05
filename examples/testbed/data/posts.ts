import type { Author, Post } from '@/lib/types';

export const authors: Author[] = [
  {
    id: 'maya-okafor',
    name: 'Maya Okafor',
    bio: 'Maya runs a two-acre market garden outside Boise and writes about growing more with less.',
    avatar: 'https://picsum.photos/seed/ridgeline-maya/160/160',
  },
  {
    id: 'dale-brennan',
    name: 'Dale Brennan',
    bio: 'Dale has fixed fences, tractors and barn doors for thirty years. He likes tools that last.',
    avatar: 'https://picsum.photos/seed/ridgeline-dale/160/160',
  },
];

export const posts: Post[] = [
  {
    slug: 'raised-beds-first-season',
    title: 'Your First Season with Raised Beds',
    date: '2026-03-14',
    leadImage: 'https://picsum.photos/seed/ridgeline-post1/1200/600',
    excerpt: 'Soil mix, spacing and what to plant first, from someone who got it wrong twice.',
    body: '<p>Raised beds warm up faster in spring, drain better and keep your back happier. Start with a <strong>60/40 mix</strong> of topsoil and compost.</p><p>Plant greens first. They forgive mistakes, and you will make some.</p>',
    authorId: 'maya-okafor',
  },
  {
    slug: 'fence-repair-checklist',
    title: 'The Spring Fence Repair Checklist',
    date: '2026-04-02',
    leadImage: 'https://picsum.photos/seed/ridgeline-post2/1200/600',
    excerpt: 'Walk the line before the herd does. Eight things to check after a hard winter.',
    body: '<p>Frost heave loosens posts every winter. Walk the whole line and push on every post: <em>if it moves, reset it</em>.</p><p>Check tension on high-tensile wire last, after the posts are solid.</p>',
    authorId: 'dale-brennan',
  },
  {
    slug: 'backyard-flock-basics',
    title: 'Backyard Flock Basics',
    date: '2026-05-20',
    leadImage: 'https://picsum.photos/seed/ridgeline-post3/1200/600',
    excerpt: 'Coop size, feed and the one mistake every new keeper makes with water.',
    body: '<p>Give each bird at least <strong>four square feet</strong> inside the coop. Crowded hens peck.</p><p>Water freezes before feed does. Plan for it before the first cold snap.</p>',
    authorId: 'maya-okafor',
  },
];
