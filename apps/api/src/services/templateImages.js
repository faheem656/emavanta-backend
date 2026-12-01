import sharp from 'sharp';
import { badRequest } from '../../../../packages/shared/errors.js';

export const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
export const IMAGE_BODY_LIMIT = Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 8192;
export const MAX_WORKSPACE_IMAGES = 200;

export function imagePublicOrigin(request) {
  // Local browser -> Next proxy -> local API. APP_URL often still contains a
  // deployment example: never publish that host for a local development upload.
  // Explicit asset origin wins; production never trusts request-provided origins.
  if (process.env.NODE_ENV !== 'production' && !process.env.TEMPLATE_IMAGE_BASE_URL?.trim()) {
    for (const raw of [request?.headers?.origin, request?.headers?.referer]) {
      try {
        const local = new URL(raw);
        if (['http:','https:'].includes(local.protocol) && !local.username && !local.password &&
          /^(localhost|127\.0\.0\.1|\[::1\])$/.test(local.hostname)) return local.origin;
      } catch {}
    }
  }
  const raw = String(process.env.TEMPLATE_IMAGE_BASE_URL || process.env.APP_URL || '').trim();
  let url;
  try { url = new URL(raw); } catch { throw badRequest('Image hosting is not configured. Ask your administrator to set the public app URL.'); }
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) throw badRequest('Image hosting needs a valid public origin without a path.');
  if (process.env.NODE_ENV === 'production' && (url.protocol !== 'https:' || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname))) throw badRequest('Image hosting needs a public HTTPS origin.');
  return url.origin;
}

export async function normalizeTemplateImage(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('Choose a valid image file.');
  if (!['image/jpeg','image/png','image/webp'].includes(input.mimeType)) throw badRequest('Choose a JPG, PNG or WebP image. SVG, GIF and other files are not supported.');
  const data = input.base64;
  if (typeof data !== 'string' || !data.length || data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw badRequest('Choose a valid image smaller than 3 MB.');
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== data) throw badRequest('Choose a valid image smaller than 3 MB.');
  try {
    const image = sharp(bytes, { limitInputPixels: 24000000, animated: false, failOn: 'warning' });
    const metadata = await image.metadata();
    if (!['jpeg','png','webp'].includes(metadata.format) || (metadata.pages || 1) > 1) throw Error('Unsupported image');
    const declared = {'image/jpeg':'jpeg','image/png':'png','image/webp':'webp'}[input.mimeType];
    if (declared !== metadata.format) throw Error('MIME mismatch');
    // Decode and re-encode: strips EXIF/location metadata and trailing payloads.
    // PNG keeps transparency; JPEG gives other images broad email-client support.
    let pipeline = image.rotate().resize({ width:1600, height:1600, fit:'inside', withoutEnlargement:true });
    let output = metadata.hasAlpha ? await pipeline.png({ compressionLevel:9 }).toBuffer({resolveWithObject:true})
      : await pipeline.jpeg({quality:85,mozjpeg:true}).toBuffer({resolveWithObject:true});
    if (output.data.length > MAX_IMAGE_BYTES) {
      output = await sharp(output.data).flatten({background:'#ffffff'}).jpeg({quality:80,mozjpeg:true}).toBuffer({resolveWithObject:true});
    }
    if (output.data.length > MAX_IMAGE_BYTES) throw Error('Too large');
    const filename = String(input.filename || 'image').replace(/[^a-zA-Z0-9._ -]/g,'').slice(0,100) || 'image';
    return { filename, mimeType:output.info.format==='png'?'image/png':'image/jpeg',
      width:output.info.width,height:output.info.height,size:output.data.length,base64:output.data.toString('base64') };
  } catch { throw badRequest('This image could not be read. Use a non-animated JPG, PNG or WebP image up to 3 MB and 24 megapixels.'); }
}

// Bound decoder work per API process; do not starve other API requests.
const activeUploads = new Map();
let totalUploads = 0;
export async function withImageUploadSlot(organizationId, operation) {
  if ((activeUploads.get(organizationId)||0) >= 2 || totalUploads >= 8) {
    const error = new Error('Image uploads are busy. Please try again shortly.');
    error.statusCode=429;error.code='UPLOAD_BUSY';throw error;
  }
  totalUploads++;activeUploads.set(organizationId,(activeUploads.get(organizationId)||0)+1);
  try { return await operation(); }
  finally {
    totalUploads--;const left=(activeUploads.get(organizationId)||1)-1;
    if(left)activeUploads.set(organizationId,left);else activeUploads.delete(organizationId);
  }
}
