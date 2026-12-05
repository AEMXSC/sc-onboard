'use client';

import { useEffect, useState } from 'react';

/** Live data from the store system: not content, so it must not be modeled. */
export default function StoreHours() {
  const [hours, setHours] = useState<string>('Checking today’s hours…');
  useEffect(() => {
    fetch('/api/hours')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { today: string }) => setHours(d.today))
      .catch(() => setHours('Hours unavailable'));
  }, []);
  return <p className="store-hours">{hours}</p>;
}
