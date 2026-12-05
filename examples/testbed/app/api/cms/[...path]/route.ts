// A mock of the Contentful Content Delivery API for this space, so SC Onboard's Contentful importer
// can be tested without a real Contentful account:
//   GET /api/cms/spaces/ridgeline/environments/master/content_types
//   GET /api/cms/spaces/ridgeline/environments/master/entries?content_type=<id>[&fields.slug=<slug>]
//   GET /api/cms/spaces/ridgeline/environments/master/assets
// Like the real API it needs a bearer token (any non-empty value here).
import { assetList, contentTypes, entries } from '@/lib/cms-space';

const json = (body: unknown, status = 200) => Response.json(body, { status });

export async function GET(req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  if (!/^Bearer \S+/.test(req.headers.get('authorization') ?? '')) {
    return json({ sys: { id: 'AccessTokenInvalid' }, message: 'The access token you sent could not be found or is invalid.' }, 401);
  }
  const { path } = await params;
  const [, space, , env, resource] = path;
  if (space !== 'ridgeline' || env !== 'master') return json({ sys: { id: 'NotFound' } }, 404);

  if (resource === 'content_types') {
    return json({ sys: { type: 'Array' }, total: contentTypes.length, items: contentTypes });
  }
  if (resource === 'assets') {
    return json({ sys: { type: 'Array' }, total: assetList.length, items: assetList });
  }
  if (resource === 'entries') {
    const q = new URL(req.url).searchParams;
    const type = q.get('content_type');
    const slug = q.get('fields.slug');
    const items = entries.filter((e) => (!type || e.sys.contentType.sys.id === type)
      && (!slug || e.fields.slug === slug));
    return json({
      sys: { type: 'Array' },
      total: items.length,
      items,
      includes: { Entry: entries, Asset: assetList },
    });
  }
  return json({ sys: { id: 'NotFound' } }, 404);
}
