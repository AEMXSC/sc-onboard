import type { Product } from '@/lib/types';

export const products: Product[] = [
  {
    slug: 'cedar-raised-bed',
    name: 'Cedar Raised Garden Bed',
    price: 149.99,
    image: 'https://picsum.photos/seed/ridgeline-bed/640/480',
    badge: 'bestseller',
    url: 'https://ridgeline.example/shop/cedar-raised-bed',
  },
  {
    slug: 'steel-tool-chest',
    name: 'Steel Rolling Tool Chest',
    price: 329,
    image: 'https://picsum.photos/seed/ridgeline-chest/640/480',
    badge: 'new',
    url: 'https://ridgeline.example/shop/steel-tool-chest',
  },
  {
    slug: 'poultry-feeder',
    name: 'Galvanized Poultry Feeder',
    price: 39.5,
    image: 'https://picsum.photos/seed/ridgeline-feeder/640/480',
    url: 'https://ridgeline.example/shop/poultry-feeder',
  },
  {
    slug: 'work-boots',
    name: 'Waterproof Ranch Work Boots',
    price: 119,
    image: 'https://picsum.photos/seed/ridgeline-boots/640/480',
    badge: 'sale',
    url: 'https://ridgeline.example/shop/work-boots',
  },
  {
    slug: 'fence-post-driver',
    name: 'Heavy-Duty Fence Post Driver',
    price: 64.99,
    image: 'https://picsum.photos/seed/ridgeline-driver/640/480',
    url: 'https://ridgeline.example/shop/fence-post-driver',
  },
  {
    slug: 'led-barn-light',
    name: 'Dusk-to-Dawn LED Barn Light',
    price: 89,
    image: 'https://picsum.photos/seed/ridgeline-light/640/480',
    badge: 'new',
    url: 'https://ridgeline.example/shop/led-barn-light',
  },
];
