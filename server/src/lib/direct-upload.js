import path from 'node:path';

import { prisma } from '@/lib/db.js';
import { effectivePolicy } from '@/lib/policy.js';
import { directUploadsSupported, presignUpload, pendingReference, finalReference, headObject, readObjectHead, copyObject, removeObject, DIRECT_UPLOAD_TTL_SECONDS } from '@/lib/storage.js';

/**
 * Direct-to-R2 screenshot uploads. The device asks for a grant, PUTs the bytes
 * to a short-lived presigned URL, then calls finalize; only finalize creates
 * the database row, and only after the server has looked at the object itself.
 * The storage credentials never leave the server and the device cannot choose
 * the object key: it is derived here from the authenticated user, the capture
 * day and the screenshot id.
 */
export const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
export const MAX_THUMBNAIL_BYTES = 256 * 1024;

const reply = (status, body) => ({ status, body });

function parseMeta(input) {
  const meta = input && typeof input === 'object' ? input : {};
  const clientId = String(meta.id || '').slice(0, 120);
  const capturedAt = new Date(meta.capturedAt);
  if (!clientId || Number.isNaN(capturedAt.getTime())) return null;
  const bytes = Number(meta.bytes);
  const thumbnailBytes = Number(meta.thumbnailBytes || 0);
  return { meta, clientId, capturedAt, bytes, thumbnailBytes };
}

/** Same layout the legacy endpoint uses, so both flows file objects identically. */
function keyFor(userId, parsed) {
  const day = parsed.capturedAt.toISOString().slice(0, 10);
  return path.posix.join('screenshots', userId, day, `${parsed.clientId.replace(/[^\w.-]/g, '_')}.jpg`);
}

const stored = (row) => reply(200, { ok: true, id: row.id, url: `/api/image/${row.id}`, duplicate: true });

async function checkSession(userId, meta) {
  if (!meta.sessionId) return { ok: true, sessionId: null };
  const session = await prisma.workSession.findUnique({ where: { id: String(meta.sessionId) }, select: { id: true, userId: true } });
  if (!session) return { ok: true, sessionId: null }; // Not synced yet: stored unlinked, as the legacy route does.
  if (session.userId !== userId) return { ok: false };
  return { ok: true, sessionId: session.id };
}

export async function grantScreenshotUpload(device, input) {
  if (!directUploadsSupported()) return reply(501, { error: 'Direct uploads are not available', direct: false });
  const parsed = parseMeta(input);
  if (!parsed) return reply(400, { error: 'id and capturedAt are required' });
  if (!Number.isInteger(parsed.bytes) || parsed.bytes <= 0) return reply(400, { error: 'bytes is required' });
  if (parsed.bytes > MAX_SCREENSHOT_BYTES) return reply(413, { error: 'File too large' });
  if (!Number.isInteger(parsed.thumbnailBytes) || parsed.thumbnailBytes < 0 || parsed.thumbnailBytes > MAX_THUMBNAIL_BYTES) return reply(413, { error: 'Thumbnail too large' });
  if (input?.contentType && input.contentType !== 'image/jpeg') return reply(415, { error: 'Only JPEG images are accepted' });

  const policy = await effectivePolicy(device.userId, device.user?.overrides);
  if (!policy.screenshots?.enabled) return reply(403, { error: 'Screenshots are not enabled for this account' });
  if (!(await checkSession(device.userId, parsed.meta)).ok) return reply(403, { error: 'Session does not belong to this account' });

  const existing = await prisma.screenshot.findUnique({ where: { userId_clientId: { userId: device.userId, clientId: parsed.clientId } }, select: { id: true } });
  if (existing) return reply(200, { ok: true, alreadyStored: true, id: existing.id, url: `/api/image/${existing.id}` });

  const key = keyFor(device.userId, parsed);
  const expiresAt = new Date(Date.now() + DIRECT_UPLOAD_TTL_SECONDS * 1000).toISOString();
  const target = (name, size) => ({
    url: presignUpload(pendingReference(name), { contentType: 'image/jpeg', contentLength: size, expires: DIRECT_UPLOAD_TTL_SECONDS }),
    method: 'PUT',
    headers: { 'content-type': 'image/jpeg' },
  });
  return reply(200, {
    ok: true,
    direct: true,
    expiresAt,
    upload: target(key, parsed.bytes),
    ...(parsed.thumbnailBytes ? { thumbnail: target(`${key}.thumb.jpg`, parsed.thumbnailBytes) } : {}),
  });
}

async function verifyObject(reference, expectedSize) {
  const head = await headObject(reference);
  if (!head) return { state: 'missing' };
  if (head.size !== expectedSize || (head.contentType || '').split(';')[0].trim().toLowerCase() !== 'image/jpeg') return { state: 'mismatch' };
  const first = await readObjectHead(reference, 2);
  if (first[0] !== 0xff || first[1] !== 0xd8) return { state: 'mismatch' };
  return { state: 'ok' };
}

export async function finalizeScreenshotUpload(device, input) {
  if (!directUploadsSupported()) return reply(501, { error: 'Direct uploads are not available', direct: false });
  const parsed = parseMeta(input);
  if (!parsed) return reply(400, { error: 'id and capturedAt are required' });
  if (!Number.isInteger(parsed.bytes) || parsed.bytes <= 0 || parsed.bytes > MAX_SCREENSHOT_BYTES) return reply(400, { error: 'bytes is invalid' });
  if (!Number.isInteger(parsed.thumbnailBytes) || parsed.thumbnailBytes < 0 || parsed.thumbnailBytes > MAX_THUMBNAIL_BYTES) return reply(400, { error: 'thumbnailBytes is invalid' });

  const { userId } = device;
  const existing = await prisma.screenshot.findUnique({ where: { userId_clientId: { userId, clientId: parsed.clientId } }, select: { id: true } });
  if (existing) return stored(existing);
  const session = await checkSession(userId, parsed.meta);
  if (!session.ok) return reply(403, { error: 'Session does not belong to this account' });

  const key = keyFor(userId, parsed);
  const objects = [{ key, size: parsed.bytes }];
  if (parsed.thumbnailBytes) objects.push({ key: `${key}.thumb.jpg`, size: parsed.thumbnailBytes });

  // Bytes are verified where they were staged; a previous finalize that died after
  // the copy but before the row left them at the final key, which also counts.
  for (const object of objects) {
    let check = await verifyObject(pendingReference(object.key), object.size);
    if (check.state === 'missing') check = await verifyObject(finalReference(object.key), object.size);
    else if (check.state === 'ok') object.staged = true;
    if (check.state === 'missing') return reply(409, { error: 'Upload not found; send the bytes again', retry: true });
    if (check.state === 'mismatch') {
      // Never keep an object that is not what was promised.
      await removeObject(pendingReference(object.key)).catch(() => {});
      return reply(422, { error: 'Uploaded object does not match the grant' });
    }
  }
  for (const object of objects) {
    if (object.staged) {
      await copyObject(pendingReference(object.key), finalReference(object.key));
      await removeObject(pendingReference(object.key)).catch(() => {}); // The stale-staging sweep covers a failure here.
    }
  }

  const meta = parsed.meta;
  const data = {
    userId,
    clientId: parsed.clientId,
    sessionId: session.sessionId,
    capturedAt: parsed.capturedAt,
    monitorIndex: Math.max(0, Math.floor(Number(meta.monitorIndex) || 0)),
    monitorLabel: String(meta.monitorLabel || '').slice(0, 80),
    width: Math.max(0, Math.floor(Number(meta.width) || 0)),
    height: Math.max(0, Math.floor(Number(meta.height) || 0)),
    bytes: parsed.bytes,
    activityPercent: meta.activityPercent === null || meta.activityPercent === undefined ? null : Math.min(100, Math.max(0, Math.floor(Number(meta.activityPercent)))),
    blurred: Boolean(meta.blurred),
    storagePath: finalReference(key),
  };
  const row = await prisma.screenshot.upsert({ where: { userId_clientId: { userId, clientId: parsed.clientId } }, create: data, update: data });
  return reply(200, { ok: true, id: row.id, url: `/api/image/${row.id}` });
}
