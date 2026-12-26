<div align="center">
  <img src="./assets/hero.png" alt="Recruvia Hero" />
</div>

<br />

<div align="center">

[![Typing SVG](https://readme-typing-svg.demolab.com?font=Inter&weight=900&size=28&pause=1000&color=B50002&center=true&vCenter=true&width=600&lines=Upload.+Parse.+Rank.;AI-Powered+Candidate+Screening.;Deep+resume+analysis.;Next.js+16+%7C+Prisma+Postgres+%7C+Upstash+Blob;Gemini+2.0+Flash)](https://git.io/typing-svg)

<br />

<a href="https://recruvia.spyguy.dev/">
  <img src="https://img.shields.io/badge/web-live-B50002?style=for-the-badge&labelColor=EFE6DE" alt="Live App" />
</a>
<img src="https://img.shields.io/badge/version-v1.0.0-B50002?style=for-the-badge&labelColor=EFE6DE" alt="Version v1.0.0" />

<br />

![AI Engine](https://img.shields.io/badge/ai_engine-Gemini_2.0_Flash-B50002?style=for-the-badge&logo=google&logoColor=white)
![Frontend](https://img.shields.io/badge/frontend-Next.js_16_·_React_19-B50002?style=for-the-badge&logo=next.js&logoColor=white)
![Database](https://img.shields.io/badge/database-Prisma_Postgres_·_Prisma_7-B50002?style=for-the-badge&logo=prisma&logoColor=white)
![Storage](https://img.shields.io/badge/storage-Upstash_Blob_(Private)-B50002?style=for-the-badge&logo=cloudflare&logoColor=white)
![Deployed on](https://img.shields.io/badge/deployed_on-Vercel-B50002?style=for-the-badge&logo=vercel&logoColor=white)

<br />

[![Try it live](https://img.shields.io/badge/Try%20it%20live-%E2%86%92-B50002?style=for-the-badge&labelColor=EFE6DE)](https://recruvia.spyguy.dev/)&nbsp;&nbsp;[![Clone Repository](https://img.shields.io/badge/Clone%20Repository-%E2%86%92-B50002?style=for-the-badge&labelColor=EFE6DE)](https://github.com/Prathmesh-D/Recruvia.git)&nbsp;&nbsp;[![Report a bug](https://img.shields.io/badge/Report%20a%20bug-%E2%86%92-B50002?style=for-the-badge&labelColor=EFE6DE)](https://github.com/Prathmesh-D/Recruvia/issues)

</div>

---

## Overview

**Recruvia** is an AI-powered resume screening and candidate ranking platform designed for hiring managers, recruiters, and engineering teams. Instead of manually reading dozens of resumes per opening, you can upload a batch of candidate resumes, provide a job description, and receive structured, explainable rankings in real time—with no account setup required.

---

## Features

- **AI-Powered Resume Screening:** Evaluates candidate resumes against job requirements using Google Gemini 2.0 Flash with strict JSON output formatting and automatic deterministic mock fallback when no `GOOGLE_API_KEY` is configured.
- **Job Description Analysis:** Paste a job description or upload a `.txt` / `.pdf` file; extracts role title, required skills, preferred skills, experience level, and education requirements.
- **Candidate Scoring & Ranking:** Scores each candidate on a 0–100 scale across hard skills, experience, education, and keywords, along with matched/missing technical skills and a written scoring rationale.
- **PDF, DOC & DOCX Resume Support:** Validates uploaded files via magic-byte inspection (`file-type`) and enforces a 5 MB per-file limit before parsing text with `pdf2json` and `mammoth`.
- **Real-Time Screening Progress (SSE):** Streams per-candidate scoring updates and completion status to the UI via Server-Sent Events (`/api/v1/sessions/[id]/progress`).
- **Private Resume Storage & Signed Downloads:** Stores uploaded resumes in a private Upstash Blob bucket with SHA-256 verification and serves time-limited (5-minute) signed read URLs for inline viewing or download.
- **Results Dashboard & CSV Export:** Inspect ranked candidates in a detail drawer, resume sessions by Session ID, delete individual resumes, and export ranked results to CSV.

---

## Tech Stack

| Layer | Technologies |
| :--- | :--- |
| **Framework & UI** | Next.js 16.2 (App Router), React 19, TypeScript 5, Tailwind CSS v4, Framer Motion, Zustand, Lucide Icons, Sonner |
| **Database & ORM** | Prisma 7 (`@prisma/adapter-pg`, `pg`) on **Prisma Postgres** (pooled runtime + direct migration connections) |
| **File Storage** | **Upstash Blob** (`@upstash/blob`, private bucket, server-side SHA-256 checks, 5-minute signed read URLs) |
| **AI & Document Parsing** | `@google/generative-ai` (`gemini-2.0-flash`), `zod`, `pdf2json`, `pdf-parse`, `mammoth`, `file-type` |
| **Export & Concurrency** | `csv-stringify`, `p-limit`, `react-dropzone` |
| **Hosting** | Vercel (serverless API routes + Node.js SSE runtime) |

---

## Architecture

1. **Session Initialization:** A user starts a screening round (`POST /api/v1/sessions`), generating a UUID `Session` in Prisma Postgres.
2. **Resume Ingestion & Private Storage:** Uploaded files (`POST /api/v1/sessions/[id]/resumes`) undergo size (`<= 5 MB`) and magic-byte validation (`pdf`, `doc`, `docx`), text extraction, and SHA-256-verified upload to the private **Upstash Blob** bucket (`{sessionId}/{fileId}.{ext}` with `cache: "no-store"`). Only after a successful blob upload is the `CandidateResult` row written to **Prisma Postgres** (with automatic blob cleanup if the DB write fails).
3. **Job Description & AI Screening:** The JD is saved (`POST /api/v1/sessions/[id]/jd`), and `POST /api/v1/sessions/[id]/analyze` throttles scoring requests (`p-limit`), writes candidate sub-scores and ranks in a Prisma transaction, and triggers real-time UI updates over SSE (`GET /api/v1/sessions/[id]/progress`).
4. **Secure Resume Access & Deletion:** Resumes are never exposed at permanent public URLs. Viewing or downloading (`/api/v1/sessions/[id]/resumes/[fileId]/url`) verifies `sessionId` ownership and object existence before redirecting (`302`, `Cache-Control: no-store`) to a 5-minute Upstash Blob signed URL. Deleting a resume removes both the Upstash Blob object and the `CandidateResult` row.

```mermaid
flowchart LR
  U[Browser / Next.js UI] -->|Upload PDF/DOCX| API[Next.js API Routes]
  API -->|Validate & Put SHA-256| UB[(Upstash Blob Private Bucket)]
  API -->|Read/Write Records| PP[(Prisma Postgres)]
  API -->|Score Resumes| AI[Gemini 2.0 Flash]
  API -->|SSE Progress Stream| U
  U -->|View / Download Resume| URL[Signed URL Route]
  URL -->|5m Signed Read URL| UB
```

---

## Getting Started

### Prerequisites

- **Node.js** 20+
- A **Prisma Postgres** database ([Prisma Console](https://console.prisma.io)) with both Pooled (`DATABASE_URL`) and Direct (`DIRECT_URL`) connection strings
- A **Private Upstash Blob** bucket ([Upstash Console](https://console.upstash.com))
- *(Optional)* A **Google Gemini API key** ([Google AI Studio](https://aistudio.google.com/apikey)) — if omitted, Recruvia falls back to deterministic local mock scoring

### Local Setup

1. **Clone and install dependencies** (`postinstall` automatically runs `prisma generate`):

   ```bash
   git clone https://github.com/Prathmesh-D/Recruvia.git
   cd Recruvia
   npm install
   ```

2. **Configure environment variables:**

   ```bash
   cp .env.example .env
   ```

   Populate `.env` with your local credentials (see [Environment Variables](#environment-variables)).

3. **Apply Prisma migrations and generate client:**

   ```bash
   npx prisma migrate deploy
   npx prisma generate
   ```

4. **Run the development server:**

   ```bash
   npm run dev
   ```

   Open `http://localhost:3000`.

### Useful Commands

```bash
npm run dev        # Start Next.js dev server
npm run build      # Production build
npm run start      # Start production server
npx tsc --noEmit   # TypeScript typecheck
node --test tests/storage-and-migration.test.mjs  # Storage adapter unit tests
```

---

## Environment Variables

All environment variables are **server-side only** (none use `NEXT_PUBLIC_`). See [`.env.example`](.env.example).

| Variable | Required | Description | Where to Obtain |
| :--- | :--- | :--- | :--- |
| `DATABASE_URL` | Yes | Pooled PostgreSQL connection string used at runtime by `@prisma/adapter-pg` | Prisma Console → Prisma Postgres → Connection Strings (**Pooled**) |
| `DIRECT_URL` | Yes (CLI / Migrations) | Direct (non-pooled) PostgreSQL connection string used by `prisma migrate deploy` via `prisma.config.ts` | Prisma Console → Prisma Postgres → Connection Strings (**Direct**) |
| `UPSTASH_BLOB_TOKEN` | Yes | Private bucket token used by `@upstash/blob` | Upstash Console → Blob → Private bucket → Token |
| `GOOGLE_API_KEY` | Optional | Gemini API key for AI JD parsing and resume scoring (uses mock fallback if unset) | Google AI Studio → API Keys |

---

## Deployment (Vercel)

Recruvia is deployed on **Vercel** at [recruvia.spyguy.dev](https://recruvia.spyguy.dev/).

1. Connect the GitHub repository to Vercel (`npm run build`, `postinstall` runs `prisma generate`).
2. Add the server-side environment variables in **Vercel → Project Settings → Environment Variables**:
   - `DATABASE_URL` (Prisma Postgres **Pooled** URL)
   - `DIRECT_URL` (Prisma Postgres **Direct** URL)
   - `UPSTASH_BLOB_TOKEN` (Private Upstash Blob bucket token)
   - `GOOGLE_API_KEY` (Gemini API key)
3. Ensure your Prisma Postgres schema is initialized (`npx prisma migrate deploy` against `DIRECT_URL`) and that your Upstash Blob bucket visibility is set to **Private**.
4. Verify deployment health via `GET /api/v1/health` (`{"status":"ok","database":"connected"}`).

Additional infrastructure notes are available in [docs/MIGRATION.md](docs/MIGRATION.md).

---

## Demo & Screenshots

### Dashboard Preview

<div align="center">
  <img src="./assets/homepage.png" alt="Recruvia Homepage Preview" width="100%" style="border-radius: 12px; border: 2px solid #1A1412; box-shadow: 6px 6px 0px #1A1412;" />
</div>

### Video Demonstration

<div align="center">
  <p>Watch the Recruvia walkthrough on YouTube:</p>
  <a href="https://youtu.be/c_kCZlfsYeU">
    <img src="https://img.shields.io/badge/YouTube-Watch_Demo_Video-FF0000?style=for-the-badge&logo=youtube&logoColor=white" alt="Watch on YouTube" />
  </a>
  <br /><br />
  <a href="https://youtu.be/c_kCZlfsYeU">
    <img src="https://img.youtube.com/vi/c_kCZlfsYeU/maxresdefault.jpg" alt="Watch the Demo on YouTube" width="80%" style="border-radius: 16px; border: 2px solid #1A1412; box-shadow: 4px 4px 0px #1A1412;" />
  </a>
</div>

---

## Project Structure

```text
Recruvia/
├── prisma/
│   ├── schema.prisma                # PostgreSQL schema (Session, JobDescription, CandidateResult)
│   └── migrations/0001_init/        # Tracked baseline SQL migration
├── public/
│   └── og-image.png                 # Open Graph / social preview image (1200x630)
├── src/
│   ├── app/
│   │   ├── api/v1/                  # Health, sessions, resumes, JD, analyze, SSE progress, export
│   │   ├── new/                     # Resume upload & JD wizard steps
│   │   └── session/[sessionId]/     # Live SSE progress & ranked results dashboard
│   ├── components/                  # Neobrutalist UI components
│   └── lib/
│       ├── prisma.ts                # PrismaClient + @prisma/adapter-pg singleton
│       ├── fileStorage.ts           # Private Upstash Blob adapter
│       ├── fileParser.ts            # PDF / DOCX text extraction
│       ├── gemini.ts & scoring.ts   # Gemini 2.0 Flash + fallback scoring
│       └── store.ts                 # Zustand client state
├── docs/MIGRATION.md                # Completed migration & architecture summary
└── tests/                           # Storage adapter unit tests
```

---

<div align="center">

<img src="https://github.com/Prathmesh-D.png" width="52" height="52" style="border-radius:50%;" alt="Prathmesh Deshkar" />

Built by **[Prathmesh Deshkar](https://github.com/Prathmesh-D)**

[![Star on GitHub](https://img.shields.io/github/stars/Prathmesh-D/Recruvia?style=for-the-badge&color=B50002&labelColor=EFE6DE&label=★%20Star%20on%20GitHub)](https://github.com/Prathmesh-D/Recruvia/stargazers)

</div>
