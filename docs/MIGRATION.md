# Recruvia Migration & Deployment Guide (Supabase → Prisma Postgres + Upstash Blob)

This guide covers the exact, non-destructive procedure for migrating Recruvia from Supabase (PostgreSQL + Storage) to **Prisma Postgres** and **Upstash Blob (Private Bucket)** while keeping Vercel hosting and Gemini AI unchanged.

---

## 1. Environment Variables & Security Rules

| Variable | Required | Where to Obtain | Local `.env` | Vercel Env | Exposure |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `DATABASE_URL` | Yes | Prisma Console → Prisma Postgres → **Pooled** connection string (`postgres://...`) | Yes | Yes | Server-only |
| `DIRECT_URL` | For CLI / Migrations | Prisma Console → Prisma Postgres → **Direct** connection string (`postgres://...`) | Yes | Optional (CI/build) | Server-only |
| `UPSTASH_BLOB_TOKEN` | Yes | Upstash Console → Blob → **Private** bucket → Token | Yes | Yes | Server-only |
| `GOOGLE_API_KEY` | Optional | Google AI Studio → API Key | Yes | Yes | Server-only |

> **Note:** `@upstash/blob` requires only `UPSTASH_BLOB_TOKEN` (it encodes the bucket ID and domain internally; no `UPSTASH_BLOB_URL` variable is used). Never prefix any of these variables with `NEXT_PUBLIC_`.

---

## 2. Step-by-Step Production Migration (Non-Destructive)

Do **not** delete or modify your original Supabase project, database, or storage bucket until the new deployment is verified.

### Step 1: Provision Target Services
1. Create a **Prisma Postgres** database in Prisma Console (or via Vercel Marketplace) and copy both the **Pooled** (`DATABASE_URL`) and **Direct** (`DIRECT_URL`) connection strings.
2. Create an **Upstash Blob** bucket in the Upstash Console with visibility set to **Private**, and copy `UPSTASH_BLOB_TOKEN`.

### Step 2: Apply Schema-Aware Migration to Prisma Postgres
Never run `prisma db push` against production. Apply the tracked SQL migration (`prisma/migrations/0001_init/migration.sql`) against the **target** `DIRECT_URL`:

```bash
# PowerShell: set DIRECT_URL to your new Prisma Postgres direct URL
$env:DIRECT_URL="postgres://USER:PASSWORD@db.prisma.io:5432/postgres?sslmode=require"
npx prisma migrate deploy
npx prisma migrate status
```

Expected effect: creates `SessionStatus`, `CandidateStatus`, `Session`, `JobDescription`, `CandidateResult`, all foreign keys, and all indexes in the new Prisma Postgres database.

### Step 3: Migrate Database Records (Read-Only on Supabase)
Run a dry-run first, then migrate, then verify:

```bash
$env:SOURCE_DATABASE_URL="<EXISTING_SUPABASE_DATABASE_URL>"
$env:TARGET_DATABASE_URL="<NEW_PRISMA_POSTGRES_DIRECT_URL>"

# 1. Preview without writing
node scripts/migrate-db.mjs --dry-run

# 2. Copy records into fresh target in a transaction (fails if target is non-empty unless --upsert is passed)
node scripts/migrate-db.mjs --batch-size=100

# (If resuming/syncing into a non-empty target, use --upsert to update changed rows by updatedAt)
# node scripts/migrate-db.mjs --upsert --batch-size=100

# 3. Verify row counts, per-row SHA-256 field parity, and foreign keys
node scripts/migrate-db.mjs --verify-only
```

### Step 4: Migrate Resume Files to Private Upstash Blob Bucket
Run a dry-run first to inspect DB references and detect any unreferenced files in Supabase Storage, then migrate and verify:

```bash
$env:TARGET_DATABASE_URL="<NEW_PRISMA_POSTGRES_DIRECT_URL>"
$env:NEXT_PUBLIC_SUPABASE_URL="<EXISTING_SUPABASE_URL>"
$env:SUPABASE_SERVICE_ROLE_KEY="<EXISTING_SUPABASE_SERVICE_ROLE_KEY>"
$env:UPSTASH_BLOB_TOKEN="<NEW_UPSTASH_BLOB_TOKEN>"

# 1. Dry-run & inventory unreferenced files
node scripts/migrate-files.mjs --dry-run

# 2. Download from Supabase & upload to Upstash Blob with SHA-256 verification
node scripts/migrate-files.mjs --batch-size=10 --concurrency=3

# 3. Verify all DB fileKeys exist in Upstash Blob with matching sizes and SHA-256 (--deep-verify compares downloaded bytes)
node scripts/migrate-files.mjs --verify-only --deep-verify
```

Review `migration-reports/file-migration-report.json` (especially `unreferencedInDatabase` and `summary.failed`).

---

## 3. Vercel Deployment & Cutover

1. In **Vercel → Project Settings → Environment Variables**, add/update:
   - `DATABASE_URL` = New Prisma Postgres **Pooled** URL
   - `DIRECT_URL` = New Prisma Postgres **Direct** URL
   - `UPSTASH_BLOB_TOKEN` = New Private Upstash Blob token
   - Keep `GOOGLE_API_KEY` unchanged.
   - Remove `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (only after verifying locally or on a Preview deployment).
2. Deploy to a Vercel **Preview** environment first (or redeploy Production after local verification against the new services).
3. Verify:
   - `GET /api/v1/health` returns `{ "status": "ok", "database": "connected" }`
   - Existing session resume retrieval (`/session/<id>/results` → "View Resume File") redirects to a temporary signed Upstash Blob URL (5m expiry) and loads the file
   - New session creation, PDF/DOCX upload, JD save, SSE scoring, CSV export, and resume deletion work end-to-end.

---

## 4. Rollback Instructions

Because the original Supabase PostgreSQL database and Supabase Storage bucket remain untouched:
1. Revert the Vercel deployment to the previous working deployment (or switch `DATABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`, and `SUPABASE_SERVICE_ROLE_KEY` back to the original Supabase values in Vercel and redeploy).
2. No data or resume files were deleted from Supabase during migration, so rollback is immediate and lossless.

---

## 5. Post-Cutover Cleanup (Phase 8)

Once the new Prisma Postgres + Upstash Blob deployment is verified in production:
1. Remove `@supabase/supabase-js` from `package.json`:
   ```bash
   npm uninstall @supabase/supabase-js
   ```
2. Delete `SUPABASE_SERVICE_ROLE_KEY` and `NEXT_PUBLIC_SUPABASE_URL` from `.env` and Vercel.
3. Archive or remove `scripts/migrate-files.mjs` if no longer needed.
