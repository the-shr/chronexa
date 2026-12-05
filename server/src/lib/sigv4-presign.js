import { createHmac, createHash } from 'node:crypto';

/**
 * Minimal AWS Signature V4 query-string presigner for S3-compatible stores.
 *
 * `@aws-sdk/s3-request-presigner` is not a dependency of this project, and this
 * is ~40 lines of well-specified crypto, so it is done here rather than adding
 * a package. The result authorises ONE method on ONE object key until it
 * expires; the shared access key never leaves the server.
 */
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const encode = (value) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function presignUrl({ method = 'PUT', host, path, region = 'auto', service = 's3', accessKeyId, secretAccessKey, expires = 300, headers = {}, now = new Date(), protocol = 'https' }) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/${service}/aws4_request`;
  const signed = { host, ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])) };
  const names = Object.keys(signed).sort();
  const query = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': names.join(';'),
  };
  const canonicalQuery = Object.keys(query).sort().map((k) => `${encode(k)}=${encode(query[k])}`).join('&');
  const canonicalPath = path.split('/').map(encode).join('/');
  const canonical = [method, canonicalPath, canonicalQuery, names.map((n) => `${n}:${signed[n]}\n`).join(''), names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), service), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(toSign).digest('hex');
  return `${protocol}://${host}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
