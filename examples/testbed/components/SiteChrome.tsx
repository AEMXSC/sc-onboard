import StoreHours from './StoreHours';

const NAV = [
  { label: 'Shop', href: '/' },
  { label: 'Field notes', href: '/blog' },
  { label: 'Delivery', href: 'https://ridgeline.example/delivery' },
];

export function Header() {
  return (
    <header className="site-header">
      <a className="logo" href="/">Ridgeline Supply Co.</a>
      <nav>
        {NAV.map((n) => <a key={n.href} href={n.href}>{n.label}</a>)}
      </nav>
    </header>
  );
}

export function Footer() {
  return (
    <footer className="site-footer">
      <p>Ridgeline Supply Co. · 410 Granary Road, Twin Falls, ID</p>
      <StoreHours />
      <p className="fine">© 2026 Ridgeline Supply Co. A fictional store for testing.</p>
    </footer>
  );
}
