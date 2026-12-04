import { validVersion, isOlderVersion } from './update-version.js';
export const MINIMUM_ANDROID_VERSION = '1.2.5';
// A Windows release can become GitHub's latest before its Android APK is signed.
// Keep Android update discovery on the last signed release in that interval.
const LAST_SIGNED_ANDROID_TAG = 'v1.2.12';
let cached = null, expires = 0, pending = null;
export function getAndroidRelease() {
  if (Date.now() < expires) return Promise.resolve(cached);
  if (pending) return pending;
  pending = loadAndroidRelease().finally(() => { pending = null; });
  return pending;
}
async function loadAndroidRelease() {
  try {
    let response = await fetch('https://github.com/the-shr/chronexa/releases/latest/download/android-update.json', { next: { revalidate: 60 }, signal: AbortSignal.timeout(8000) });
    if (response.status === 404) response = await fetch(`https://github.com/the-shr/chronexa/releases/download/${LAST_SIGNED_ANDROID_TAG}/android-update.json`, { next: { revalidate: 60 }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('Unavailable');
    const data = await response.json();
    const expected = `https://github.com/the-shr/chronexa/releases/download/v${data.latestVersion}/Chronexa.Android.${data.latestVersion}.apk`;
    if (!validVersion(data.latestVersion) || isOlderVersion(data.latestVersion, MINIMUM_ANDROID_VERSION) || data.downloadUrl !== expected || !/^[a-f0-9]{64}$/.test(data.downloadSha256)) throw new Error('Invalid release');
    if (!cached || !isOlderVersion(data.latestVersion, cached.latestVersion)) cached = { latestVersion: data.latestVersion, downloadUrl: expected, downloadSha256: data.downloadSha256, releaseNotesUrl: `https://github.com/the-shr/chronexa/releases/tag/v${data.latestVersion}` };
    expires = Date.now() + 60000;
  } catch { expires = Date.now() + 15000; }
  return cached;
}
