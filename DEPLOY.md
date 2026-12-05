# Deploying Chronexa

The server runs on Vercel. The desktop agent is built separately and installed
on each employee's machine, pointed at the deployed server.

---

## How people get accounts

There is **no self-signup**, deliberately: this is a company's own tool, and
anyone able to register would be able to join the team.

1. **You seed the first admin** — once, with `npm run db:seed` (below).
2. **You add each employee** — People tab → `+` → name, work email, a temporary
   password, Role: Employee.
3. **You give them those two things** yourself.
4. **They install the desktop app and sign in** with that email and password.
5. **They change the password** from Profile, along with their name and picture.

Admins are added the same way, with Role: Admin. Admins are never tracked — no
sessions, screenshots or recordings are collected for them, so you do not need
an employee account for yourself.

When someone leaves, **Deactivate** them in People. That revokes their device
tokens immediately, so their agent can no longer send or read anything. Their
recorded history stays.

---

## Environment variables

Set all of these in the Vercel project (Settings → Environment Variables),
for Production. Values come from your `.env` — this file lists the names only.

### Required

| Name | What it is |
|---|---|
| `DATABASE_URL` | Neon **pooled** connection string |
| `DIRECT_URL` | Neon **unpooled** string, used for migrations |
| `SESSION_SECRET` | Long random string; signs the admin dashboard cookie |
| `TRUST_PROXY` | **`true`** on Vercel — see the warning below |

> `TRUST_PROXY=false` behind Vercel makes every request look like it came from
> the same IP, so one person tripping the sign-in limit locks out everyone.

### Screenshot storage (Cloudflare R2)

| Name | What it is |
|---|---|
| `STORAGE_DRIVER` | `r2` |
| `R2_ENDPOINT` | `https://<account-id>.r2.cloudflarestorage.com` |
| `R2_ACCESS_KEY_ID` | R2 API token, scoped to this bucket only |
| `R2_SECRET_ACCESS_KEY` | " |
| `R2_BUCKET` | Bucket name |
| `R2_PREFIX` | Key prefix inside the bucket |

With `STORAGE_DRIVER=r2` the desktop app uploads screenshots straight to R2 using
5-minute presigned URLs minted by the server, then confirms with the server. No
CORS rule is needed (the desktop app uploads from its main process, not a
browser). The API token needs object read, write, delete and list. Uploads are
staged under `<R2_PREFIX>/pending/`; the daily purge cron removes staged objects
older than a day, and an R2 lifecycle rule expiring that prefix after 1 day is a
sensible second net. The local driver keeps the proxied upload path.

### Rate limiting (Upstash Redis)

| Name | What it is |
|---|---|
| `UPSTASH_REDIS_REST_URL` | From the database's REST API tab |
| `UPSTASH_REDIS_REST_TOKEN` | " |

Without these, sign-in attempts are counted per serverless instance, which on
Vercel means the limit never really triggers.

### Screen recording (Google Drive)

| Name | What it is |
|---|---|
| `GOOGLE_CLIENT_ID` | OAuth client (Desktop app type) |
| `GOOGLE_CLIENT_SECRET` | " |
| `GOOGLE_REFRESH_TOKEN` | From `npm run drive:connect` |
| `GOOGLE_DRIVE_FOLDER_ID` | Printed by the same command |

Recording is off until an admin turns it on in Policy. If these are unset, the
server tells agents not to bother uploading rather than queueing forever.

### Retention and the nightly clean-up

| Name | Suggested | What it is |
|---|---|---|
| `SCREENSHOT_RETENTION_DAYS` | `30` | Older screenshots are deleted |
| `RECORDING_RETENTION_DAYS` | `14` | Older clips are deleted from Drive |
| `CRON_SECRET` | long random string | Vercel sends this to the purge endpoint |

`vercel.json` schedules `/api/cron/purge-screenshots` daily at 03:00. It refuses
to run without `CRON_SECRET`, so set it or the clean-up silently never happens
and Drive fills up.

### Not needed on Vercel

`UPLOAD_DIR` is only used by the `local` storage driver.

---

## Deploying

1. **Push** — the repo is the source; Vercel builds from `server/`.
2. **Set the root directory** to `server` in the Vercel project.
3. **Set every variable above**, then deploy.
   The build runs `prisma generate && prisma migrate deploy && next build`, so
   the schema is applied automatically.
4. **Create the first admin.** With the production `DATABASE_URL` in your shell:

   ```
   SEED_ADMIN_EMAIL="you@yourcompany.com" \
   SEED_ADMIN_NAME="Your Name" \
   SEED_ADMIN_PASSWORD="something long and private" \
   npm run db:seed
   ```

   The seed refuses to create the built-in `admin@example.com` when
   `NODE_ENV=production`, so a known password cannot reach a live deployment.

5. **Sign in** at `https://<your-deployment>/login` and add your team.

---

## Pointing the desktop app at it

An installed build points at the deployment automatically; only a build run
from source uses `http://localhost:3000`. The switch is `app.isPackaged` in
`desktop/electron/lib/settings.js`, and the deployment URL is the
`PRODUCTION_SERVER` constant there — change that one line if the deployment
URL changes (e.g. a custom domain).

`CHRONEXA_SERVER=<url>` overrides both, for pointing an installer at a staging
server without rebuilding.

Build the installer to hand out:

```
cd desktop
npm run dist
```

The Windows installer lands in `desktop/release/` as `Chronexa Setup <version>.exe`.

---


## Automatic desktop releases (1.1.10 and later)

The server reads the latest published stable release from:

`https://github.com/the-shr/chronexa/releases/latest/download/update.json`

The tag-triggered desktop workflow builds the Windows installer, calculates its SHA-256, and uploads the EXE, `update.json` and `SHA256SUMS.txt` to a draft release. It publishes the release as latest only after all files are uploaded. Re-running an already published tag leaves its assets intact.

Version, download URL, checksum, release notes URL and short notes are discovered automatically. Do not edit those Vercel values for each release. Existing `DESKTOP_LATEST_VERSION`, `DESKTOP_DOWNLOAD_URL`, `DESKTOP_DOWNLOAD_SHA256`, `DESKTOP_RELEASE_NOTES_URL` and `DESKTOP_UPDATE_NOTES` values may remain; a valid published GitHub manifest takes priority. Legacy environment fallback is accepted only if it describes a valid release at least as new as the minimum supported desktop version (1.1.10).

Keep `DESKTOP_UPDATE_REQUIRED=true` to enforce the latest release, or `false` for optional updates. This is the only remaining organisation update-policy switch; it does not need changing for each release.

The public manifest endpoint is `/api/agent/version`. Protected agent endpoints use the same discovered minimum version. The desktop persists a required update lock across restarts/network failures and blocks work and tracking until installation. Settings contains Auto update On/Off (default On); Off keeps optional installations manual and cannot bypass mandatory updates. Desktop update checks run at startup and every five minutes; release metadata is cached briefly on the server.

To publish another stable version, update `desktop/package.json` and its lockfile version, optionally edit `desktop/update-notes.txt`, then push the matching `v<version>` tag. The workflow handles the installer and metadata; no Vercel environment edit is needed.

For the initial 1.1.10 rollout, publish and verify the release before deploying the server's stricter client-version rules. Existing executables need an installer update to acquire the new UI lock and Auto update setting; their API access is denied when they are below the required minimum. No database migration is needed.

## After deploying, check

- `npm run test:drive` — Drive credentials work and a file round-trips
- `npm run test:upstash` — counters really land in Redis, not process memory
- Sign in, add one employee, sign into the agent as them, confirm time appears
  on the admin Overview

---

## Starting over

`npm run clear:everything -- --dry-run` shows what exists.
`npm run clear:everything -- --yes` empties the database, the R2 bucket, the
Drive folder and the rate limit counters. It prints the database host first —
read it before confirming. There is no undo.
