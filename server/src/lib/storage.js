import fs from 'node:fs/promises';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { presignUrl } from './sigv4-presign.js';

/**
 * Screenshot storage with two drivers.
 *
 *   local — writes under UPLOAD_DIR. Development, or a VPS with a real disk.
 *   r2    — Cloudflare R2 (S3-compatible). Required on serverless, where the
 *           filesystem is ephemeral and anything written during a request
 *           disappears with the instance.
 *
 * R2 objects stay private. Images are only ever served back through
 * /api/image/:id, which requires an admin session and streams the bytes itself,
 * so no storage URL ever reaches the browser and there is no public object to
 * leak. Any other S3-compatible service (AWS, Backblaze, MinIO) works by
 * pointing R2_ENDPOINT at it.
 */

const R2_CONFIGURED = Boolean(
  process.env.R2_ENDPOINT &&
    process.env.R2_ACCESS_KEY_ID &&
    process.env.R2_SECRET_ACCESS_KEY &&
    process.env.R2_BUCKET,
);

export const driver = process.env.STORAGE_DRIVER || (R2_CONFIGURED ? 'r2' : 'local');
export const DRIVERS = ['local', 'r2'];

/**
 * Key prefix inside the bucket. Screenshots and avatars are filed beneath it in
 * their own folders. Use a bucket dedicated to this app with an API token scoped
 * to it: a prefix keeps keys tidy, but a bucket-wide delete script belonging to
 * another app does not care about prefixes, and a shared token means a breach in
 * either app exposes both.
 *
 * Changing this only affects new writes -- reads use the reference stored on the
 * row, so anything already uploaded keeps working.
 */
export function keyPrefix() {
  return (process.env.R2_PREFIX || 'chronexa').replace(/^\/+|\/+$/g, '');
}

/* --------------------------------- local -------------------------------- */

export function uploadRoot() {
  return path.resolve(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'));
}

/** Guards against `..` escaping the upload root before any file is touched. */
function resolveLocal(relative) {
  const root = uploadRoot();
  const absolute = path.resolve(root, relative);
  return absolute.startsWith(root + path.sep) ? absolute : null;
}

const localDriver = {
  async put(key, bytes) {
    const absolute = resolveLocal(key);
    if (!absolute) throw new Error('Refusing to write outside the upload root');
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, bytes);
    return key;
  },

  async get(reference) {
    const absolute = resolveLocal(reference);
    if (!absolute) return null;
    try {
      return await fs.readFile(absolute);
    } catch {
      return null;
    }
  },

  async remove(reference) {
    const absolute = resolveLocal(reference);
    if (!absolute) return;
    await fs.unlink(absolute).catch(error => { if (error.code !== 'ENOENT') throw error; });
  },
};

/* ---------------------------------- r2 ---------------------------------- */

let s3 = null;
async function s3Client() {
  if (!s3) {
    const { S3Client } = await import('@aws-sdk/client-s3');
    s3 = new S3Client({
      region: 'auto',
      endpoint: process.env.R2_ENDPOINT,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
    });
  }
  return s3;
}

const r2Driver = {
  async put(key, bytes, contentType = 'image/jpeg') {
    const { PutObjectCommand } = await import('@aws-sdk/client-s3');
    const fullKey = `${keyPrefix()}/${key}`;
    await (
      await s3Client()
    ).send(
      new PutObjectCommand({
        Bucket: process.env.R2_BUCKET,
        Key: fullKey,
        Body: bytes,
        ContentType: contentType,
        CacheControl: 'private, max-age=31536000, immutable',
      }),
    );
    // The `r2:` scheme records which driver wrote this, so reads keep working
    // even if STORAGE_DRIVER changes later.
    return `r2:${fullKey}`;
  },

  async get(reference) {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    try {
      const res = await (
        await s3Client()
      ).send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET, Key: stripScheme(reference) }));
      if (!res.Body) return null;
      return Buffer.from(await res.Body.transformToByteArray());
    } catch {
      return null;
    }
  },

  async remove(reference) {
    const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
    try {
      await (
        await s3Client()
      ).send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET, Key: stripScheme(reference) }));
    } catch (error) {
      if (error?.$metadata?.httpStatusCode !== 404 && error?.name !== 'NoSuchKey') throw error;
    }
  },
};

function stripScheme(reference) {
  return reference.startsWith('r2:') ? reference.slice(3) : reference;
}

/* -------------------------------- facade -------------------------------- */

function driverFor(reference) {
  // Decide from the stored value, not the current config, so rows written
  // before a driver change keep working.
  return reference.startsWith('r2:') ? r2Driver : localDriver;
}

function activeDriver() {
  if (driver === 'r2') return r2Driver;
  if (driver === 'local') return localDriver;
  throw new Error(`Unknown STORAGE_DRIVER "${driver}". Use one of: ${DRIVERS.join(', ')}.`);
}

/**
 * Stores one object and returns the reference to persist on the row -- a
 * relative path for local, an `r2:`-prefixed object key for R2.
 */
export async function putObject(key, bytes, contentType = 'image/jpeg') {
  return activeDriver().put(key, bytes, contentType);
}

export async function getObject(reference) {
  if (!reference) return null;
  return driverFor(reference).get(reference);
}

export async function getObjectStream(reference) {
  if (!reference) return null;
  if (reference.startsWith('r2:')) {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    try {
      const result = await (await s3Client()).send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET, Key: stripScheme(reference) }));
      return result.Body ? { body: result.Body.transformToWebStream(), length: result.ContentLength } : null;
    } catch (error) {
      if (error?.$metadata?.httpStatusCode === 404 || error?.name === 'NoSuchKey') return null;
      throw error;
    }
  }
  const absolute = resolveLocal(reference);
  if (!absolute) return null;
  try {
    const info = await fs.stat(absolute);
    return { body: Readable.toWeb(createReadStream(absolute)), length: info.size };
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function removeObject(reference) {
  if (!reference) return;
  return driverFor(reference).remove(reference);
}

/* Screenshots and avatars differ only in the key they are filed under. */
export const putScreenshot = (key, bytes) => putObject(`screenshots/${key}`, bytes, 'image/jpeg');
export const getScreenshot = getObject;
export const removeScreenshot = removeObject;

export const putAvatar = (key, bytes, contentType) => putObject(`avatars/${key}`, bytes, contentType);
export const getAvatar = getObject;
export const removeAvatar = removeObject;

/* ------------------------- direct (presigned) uploads ------------------------ */

/** Devices may PUT straight to the bucket only when R2 is the active driver. */
export const directUploadsSupported = () => driver === 'r2' && R2_CONFIGURED;

export const DIRECT_UPLOAD_TTL_SECONDS = 300;

/** Staging area for direct uploads: not referenced by any row until finalized. */
export const pendingKey = (key) => `pending/${key}`;
export const pendingReference = (key) => `r2:${keyPrefix()}/${pendingKey(key)}`;
export const finalReference = (key) => `r2:${keyPrefix()}/${key}`;

/**
 * A URL that lets the holder PUT exactly one object (exact key, content type
 * and byte length are part of the signature) for a few minutes.
 */
export function presignUpload(reference, { contentType, contentLength, expires = DIRECT_UPLOAD_TTL_SECONDS, now = new Date() }) {
  const endpoint = new URL(process.env.R2_ENDPOINT);
  return presignUrl({
    method: 'PUT',
    host: endpoint.host,
    protocol: endpoint.protocol.replace(':', ''),
    path: `${endpoint.pathname.replace(/\/+$/, '')}/${process.env.R2_BUCKET}/${stripScheme(reference)}`,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    expires: Math.min(DIRECT_UPLOAD_TTL_SECONDS, expires),
    headers: { 'content-type': contentType, 'content-length': contentLength },
    now,
  });
}

/** Size/content type of a stored object, or null when it does not exist. */
export async function headObject(reference) {
  const { HeadObjectCommand } = await import('@aws-sdk/client-s3');
  try {
    const res = await (await s3Client()).send(new HeadObjectCommand({ Bucket: process.env.R2_BUCKET, Key: stripScheme(reference) }));
    return { size: res.ContentLength, contentType: res.ContentType };
  } catch (error) {
    if (error?.$metadata?.httpStatusCode === 404 || error?.name === 'NotFound' || error?.name === 'NoSuchKey') return null;
    throw error;
  }
}

/** First bytes of an object, to check the JPEG magic number without a full download. */
export async function readObjectHead(reference, length = 2) {
  const { GetObjectCommand } = await import('@aws-sdk/client-s3');
  const res = await (await s3Client()).send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET, Key: stripScheme(reference), Range: `bytes=0-${length - 1}` }));
  return Buffer.from(await res.Body.transformToByteArray());
}

export async function copyObject(fromReference, toReference) {
  const { CopyObjectCommand } = await import('@aws-sdk/client-s3');
  await (await s3Client()).send(new CopyObjectCommand({
    Bucket: process.env.R2_BUCKET,
    Key: stripScheme(toReference),
    CopySource: `${process.env.R2_BUCKET}/${stripScheme(fromReference).split('/').map(encodeURIComponent).join('/')}`,
    CacheControl: 'private, max-age=31536000, immutable',
    MetadataDirective: 'REPLACE',
    ContentType: 'image/jpeg',
  }));
}

/** Staged objects last modified before `cutoff` (bounded; the staging prefix stays small). */
export async function listStalePending(cutoff, limit = 500) {
  const { ListObjectsV2Command } = await import('@aws-sdk/client-s3');
  const res = await (await s3Client()).send(new ListObjectsV2Command({ Bucket: process.env.R2_BUCKET, Prefix: `${keyPrefix()}/pending/`, MaxKeys: limit }));
  return (res.Contents || []).filter((o) => o.LastModified && o.LastModified < cutoff).map((o) => `r2:${o.Key}`);
}
