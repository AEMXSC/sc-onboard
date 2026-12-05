/*
 * Images into AEM Assets (AEM as a Cloud Service author), the other destination besides EW
 * media. Uses AEM's direct binary upload, as Adobe's aem-upload library does:
 *   folders   POST /api/assets/<folder>  { class: assetFolder }        (409: already there)
 *   upload    POST /content/dam/<folder>.initiateUpload.json  fileName, fileSize
 *             PUT  the binary to the upload URI(s), in parts
 *             POST <completeURI>  fileName, mimeType, uploadToken
 *   publish   POST /bin/replicate.json  cmd=Activate, path
 * The record then holds the image's publish URL (the origin SC Studio's Assets picker uses
 * when Dynamic Media isn't on: author-pX-eY → publish-pX-eY).
 *
 * Auth: an AEM token for that author (AEM_TOKEN), never the Experience Workspace sign-in.
 */

/** The author origin for a repository id, or an error a person can act on. */
export function authorOrigin(repositoryId) {
  const id = String(repositoryId ?? '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!/^author-p\d+-e\d+\.adobeaemcloud\.com$/.test(id)) {
    throw new Error(`AEM Assets needs an author repository (author-pXXXX-eYYYY.adobeaemcloud.com); got "${repositoryId ?? ''}". Set aem.repositoryId in the site's config or pass --aem-repo.`);
  }
  return `https://${id}`;
}

export const publishOrigin = (author) => author.replace('://author-', '://publish-');

/** The DAM folder and file for an image of a record: /content/dam/<org>/<site><records folder>/<model>. */
export function damTarget(proposal, record, fileName) {
  const folder = `/content/dam/${proposal.site.org}/${proposal.site.site}${record.path.slice(0, record.path.lastIndexOf('/'))}`;
  const slug = record.path.split('/').at(-1);
  return { folder, file: `${slug}-${fileName}`, path: `${folder}/${slug}-${fileName}` };
}

async function ensureFolders(author, folder, aemFetch) {
  const parts = folder.replace(/^\/content\/dam\//, '').split('/').filter(Boolean);
  for (let i = 1; i <= parts.length; i += 1) {
    const path = parts.slice(0, i).join('/');
    const res = await aemFetch(`${author}/api/assets/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ class: 'assetFolder', properties: { 'jcr:title': parts[i - 1] } }),
    });
    if (!res.ok && res.status !== 409) throw new Error(`AEM Assets: creating /content/dam/${path} returned HTTP ${res.status}`);
  }
}

/** Uploads one image and publishes it. Returns its publish URL. */
export async function uploadToAem({ author, folder, file, bytes, mimeType }, aemFetch, { putFetch = fetch } = {}) {
  await ensureFolders(author, folder, aemFetch);
  const init = await aemFetch(`${author}${folder}.initiateUpload.json`, {
    method: 'POST', body: new URLSearchParams({ fileName: file, fileSize: String(bytes.byteLength) }),
  });
  if (!init.ok) throw new Error(`AEM Assets: initiateUpload for ${file} returned HTTP ${init.status}`);
  const plan = await init.json();
  const target = plan.files?.find((f) => f.fileName === file) ?? plan.files?.[0];
  if (!target?.uploadURIs?.length || !plan.completeURI) throw new Error(`AEM Assets: initiateUpload for ${file} gave no upload URI`);
  const part = Math.max(target.minPartSize ?? 0, Math.ceil(bytes.byteLength / target.uploadURIs.length));
  for (let i = 0; i < target.uploadURIs.length && i * part < bytes.byteLength; i += 1) {
    const chunk = bytes.slice(i * part, Math.min((i + 1) * part, bytes.byteLength));
    const put = await putFetch(target.uploadURIs[i], { method: 'PUT', body: chunk }); // a pre-signed URL: no AEM token
    if (!put.ok) throw new Error(`AEM Assets: uploading part ${i + 1} of ${file} returned HTTP ${put.status}`);
  }
  const done = await aemFetch(`${author}${plan.completeURI}`, {
    method: 'POST', body: new URLSearchParams({ fileName: file, mimeType, uploadToken: target.uploadToken }),
  });
  if (!done.ok) throw new Error(`AEM Assets: completeUpload for ${file} returned HTTP ${done.status}`);
  const path = `${folder}/${file}`;
  const pub = await aemFetch(`${author}/bin/replicate.json`, { method: 'POST', body: new URLSearchParams({ cmd: 'Activate', path }) });
  if (!pub.ok) throw new Error(`AEM Assets: publishing ${path} returned HTTP ${pub.status}`);
  return `${publishOrigin(author)}${path}`;
}
