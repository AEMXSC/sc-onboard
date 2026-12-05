// Live store hours, as a store system would serve them. Not content: SC Onboard must skip it.
export const dynamic = 'force-dynamic';

const HOURS = ['8am–6pm', '7am–8pm', '7am–8pm', '7am–8pm', '7am–8pm', '7am–9pm', '7am–9pm'];

export function GET() {
  const day = new Date().getDay();
  return Response.json({ today: `Open today ${HOURS[day]}`, updatedAt: new Date().toISOString() });
}
