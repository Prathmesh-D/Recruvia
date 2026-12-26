# Recruvia Infrastructure & Migration Summary

Recruvia has completed its migration from Supabase to **Prisma Postgres** and **Upstash Blob (Private Bucket)** while keeping Vercel hosting, Next.js App Router, Prisma ORM (`@prisma/adapter-pg`), and Gemini 2.0 AI unchanged.

---

## 1. Current Production Architecture

| Component | Service / Implementation | Notes |
| :--- | :--- | :--- |
| **Database** | **Prisma Postgres** (`src/lib/prisma.ts`, `prisma/schema.prisma`) | Uses `@prisma/adapter-pg` + `pg.Pool` (`max: 5`) over pooled `DATABASE_URL` at runtime and `DIRECT_URL` for `prisma migrate deploy` |
| **Schema Migrations** | `prisma/migrations/0001_init/migration.sql` | Tracked via `_prisma_migrations`; applied with `npx prisma migrate deploy` |
| **Resume File Storage** | **Upstash Blob Private Bucket** (`src/lib/fileStorage.ts`) | `@upstash/blob` with `cache: "no-store"`, SHA-256 checksum verification, and 5-minute signed read URLs via `/api/v1/sessions/[id]/resumes/[fileId]/url` |
| **AI & Hosting** | Google Gemini 2.0 + Vercel | Unchanged |

---

## 2. Environment Variables (Server-Side Only)

| Variable | Required | Where to Obtain | Local `.env` | Vercel Env |
| :--- | :--- | :--- | :--- | :--- |
| `DATABASE_URL` | Yes | Prisma Console → Prisma Postgres → **Pooled** URL (`postgres://...`) | Yes | Yes |
| `DIRECT_URL` | For CLI / Migrations | Prisma Console → Prisma Postgres → **Direct** URL (`postgres://...`) | Yes | Optional (CI/migrations) |
| `UPSTASH_BLOB_TOKEN` | Yes | Upstash Console → Blob → **Private** bucket → Token | Yes | Yes |
| `GOOGLE_API_KEY` | Optional | Google AI Studio → API Key | Yes | Yes |

Never prefix any of these variables with `NEXT_PUBLIC_`.

---

## 3. Verification & Rollback Considerations

- **Verification:** Production deployment (`recruvia.spyguy.dev`) and local end-to-end checks verified session creation, PDF/DOCX uploads, JD parsing, SSE scoring, signed URL downloads, CSV export, and resume deletion without any Supabase dependency.
- **Rollback Considerations:** The migration started from a clean Prisma Postgres schema (`0001_init`) and an empty private Upstash Blob bucket, and the original Supabase project was not deleted during migration. Any new sessions and resumes created after cutover exist only in Prisma Postgres and Upstash Blob; rolling back to an earlier release would only expose pre-cutover state and is not recommended once production traffic has written new data.
