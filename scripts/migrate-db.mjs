#!/usr/bin/env node
/**
 * Safe, idempotent PostgreSQL data migration script:
 * Supabase PostgreSQL (read-only source) -> Prisma Postgres (target)
 *
 * Usage:
 *   SOURCE_DATABASE_URL="..." TARGET_DATABASE_URL="..." node scripts/migrate-db.mjs [--dry-run] [--verify-only] [--upsert] [--batch-size=100] [--report=migration-reports/db-migration-report.json]
 */

import "dotenv/config";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const { Client } = pg;
const MAX_SAFE_BATCH_SIZE = 1000; // 23 cols * 1000 = 23,000 params (< 65,535 PostgreSQL limit)

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    verifyOnly: false,
    upsert: false,
    batchSize: 100,
    reportPath: "migration-reports/db-migration-report.json",
  };

  for (const arg of argv) {
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--verify-only") opts.verifyOnly = true;
    else if (arg === "--upsert") opts.upsert = true;
    else if (arg.startsWith("--batch-size=")) {
      const val = Number.parseInt(arg.slice("--batch-size=".length), 10);
      if (Number.isFinite(val) && val > 0) {
        opts.batchSize = Math.min(val, MAX_SAFE_BATCH_SIZE);
      }
    } else if (arg.startsWith("--report=")) {
      opts.reportPath = arg.slice("--report=".length);
    }
  }
  return opts;
}

function redactConnectionSummary(urlString) {
  try {
    const parsed = new URL(urlString);
    return `${parsed.protocol}//${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname}`;
  } catch {
    return "[unparseable-url]";
  }
}

async function fetchTableCount(client, table) {
  const res = await client.query(`SELECT COUNT(*)::int AS count FROM "${table}"`);
  return res.rows[0].count;
}

function hashRow(row) {
  const normalized = {};
  for (const key of Object.keys(row).sort()) {
    const val = row[key];
    normalized[key] = val instanceof Date ? val.toISOString() : val;
  }
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

async function verifyTargetSchema(target) {
  const tablesRes = await target.query(`
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename IN ('Session', 'JobDescription', 'CandidateResult')
  `);
  const foundTables = new Set(tablesRes.rows.map((r) => r.tablename));
  const missingTables = ["Session", "JobDescription", "CandidateResult"].filter(
    (t) => !foundTables.has(t)
  );

  const enumsRes = await target.query(`
    SELECT typname
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public'
      AND t.typname IN ('SessionStatus', 'CandidateStatus')
  `);
  const foundEnums = new Set(enumsRes.rows.map((r) => r.typname));
  const missingEnums = ["SessionStatus", "CandidateStatus"].filter(
    (e) => !foundEnums.has(e)
  );

  if (missingTables.length > 0 || missingEnums.length > 0) {
    throw new Error(
      `Target database schema is incomplete. Missing tables: [${missingTables.join(", ")}], missing enums: [${missingEnums.join(", ")}]. Run "npx prisma migrate deploy" against DIRECT_URL first.`
    );
  }
}

async function insertBatchSessions(target, rows, upsert) {
  if (rows.length === 0) return 0;
  const cols = ["id", "status", "createdAt", "updatedAt"];
  const values = [];
  const placeholders = rows.map((row, i) => {
    const base = i * cols.length;
    values.push(row.id, row.status, row.createdAt, row.updatedAt);
    return `($${base + 1}, $${base + 2}::"SessionStatus", $${base + 3}, $${base + 4})`;
  });

  const conflictClause = upsert
    ? `ON CONFLICT ("id") DO UPDATE SET
         "status" = EXCLUDED."status",
         "createdAt" = EXCLUDED."createdAt",
         "updatedAt" = EXCLUDED."updatedAt"
       WHERE EXCLUDED."updatedAt" >= "Session"."updatedAt"`
    : `ON CONFLICT ("id") DO NOTHING`;

  const res = await target.query(
    `INSERT INTO "Session" ("id", "status", "createdAt", "updatedAt")
     VALUES ${placeholders.join(", ")}
     ${conflictClause}`,
    values
  );
  return res.rowCount ?? 0;
}

async function insertBatchJobDescriptions(target, rows, upsert) {
  if (rows.length === 0) return 0;
  const cols = [
    "id",
    "sessionId",
    "rawText",
    "title",
    "requiredSkills",
    "preferredSkills",
    "experienceYears",
    "educationLevel",
    "createdAt",
    "updatedAt",
  ];
  const values = [];
  const placeholders = rows.map((row, i) => {
    const base = i * cols.length;
    values.push(
      row.id,
      row.sessionId,
      row.rawText,
      row.title,
      row.requiredSkills,
      row.preferredSkills,
      row.experienceYears,
      row.educationLevel,
      row.createdAt,
      row.updatedAt
    );
    return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10})`;
  });

  const conflictClause = upsert
    ? `ON CONFLICT ("id") DO UPDATE SET
         "sessionId" = EXCLUDED."sessionId",
         "rawText" = EXCLUDED."rawText",
         "title" = EXCLUDED."title",
         "requiredSkills" = EXCLUDED."requiredSkills",
         "preferredSkills" = EXCLUDED."preferredSkills",
         "experienceYears" = EXCLUDED."experienceYears",
         "educationLevel" = EXCLUDED."educationLevel",
         "createdAt" = EXCLUDED."createdAt",
         "updatedAt" = EXCLUDED."updatedAt"
       WHERE EXCLUDED."updatedAt" >= "JobDescription"."updatedAt"`
    : `ON CONFLICT ("id") DO NOTHING`;

  const res = await target.query(
    `INSERT INTO "JobDescription" (
      "id", "sessionId", "rawText", "title", "requiredSkills", "preferredSkills",
      "experienceYears", "educationLevel", "createdAt", "updatedAt"
    )
    VALUES ${placeholders.join(", ")}
    ${conflictClause}`,
    values
  );
  return res.rowCount ?? 0;
}

async function insertBatchCandidates(target, rows, upsert) {
  if (rows.length === 0) return 0;
  const cols = [
    "id",
    "sessionId",
    "name",
    "email",
    "phone",
    "fileKey",
    "originalName",
    "fileSizeBytes",
    "mimeType",
    "rawResumeText",
    "totalScore",
    "skillScore",
    "experienceScore",
    "educationScore",
    "keywordScore",
    "rank",
    "matchedSkills",
    "missingSkills",
    "scoringRationale",
    "status",
    "errorMsg",
    "createdAt",
    "updatedAt",
  ];
  const values = [];
  const placeholders = rows.map((row, i) => {
    const base = i * cols.length;
    values.push(
      row.id,
      row.sessionId,
      row.name,
      row.email,
      row.phone,
      row.fileKey,
      row.originalName,
      row.fileSizeBytes,
      row.mimeType,
      row.rawResumeText,
      row.totalScore,
      row.skillScore,
      row.experienceScore,
      row.educationScore,
      row.keywordScore,
      row.rank,
      row.matchedSkills,
      row.missingSkills,
      row.scoringRationale,
      row.status,
      row.errorMsg,
      row.createdAt,
      row.updatedAt
    );
    const params = cols.map((_, idx) =>
      idx === 19 ? `$${base + idx + 1}::"CandidateStatus"` : `$${base + idx + 1}`
    );
    return `(${params.join(", ")})`;
  });

  const conflictClause = upsert
    ? `ON CONFLICT ("id") DO UPDATE SET
         "sessionId" = EXCLUDED."sessionId",
         "name" = EXCLUDED."name",
         "email" = EXCLUDED."email",
         "phone" = EXCLUDED."phone",
         "fileKey" = EXCLUDED."fileKey",
         "originalName" = EXCLUDED."originalName",
         "fileSizeBytes" = EXCLUDED."fileSizeBytes",
         "mimeType" = EXCLUDED."mimeType",
         "rawResumeText" = EXCLUDED."rawResumeText",
         "totalScore" = EXCLUDED."totalScore",
         "skillScore" = EXCLUDED."skillScore",
         "experienceScore" = EXCLUDED."experienceScore",
         "educationScore" = EXCLUDED."educationScore",
         "keywordScore" = EXCLUDED."keywordScore",
         "rank" = EXCLUDED."rank",
         "matchedSkills" = EXCLUDED."matchedSkills",
         "missingSkills" = EXCLUDED."missingSkills",
         "scoringRationale" = EXCLUDED."scoringRationale",
         "status" = EXCLUDED."status",
         "errorMsg" = EXCLUDED."errorMsg",
         "createdAt" = EXCLUDED."createdAt",
         "updatedAt" = EXCLUDED."updatedAt"
       WHERE EXCLUDED."updatedAt" >= "CandidateResult"."updatedAt"`
    : `ON CONFLICT ("id") DO NOTHING`;

  const res = await target.query(
    `INSERT INTO "CandidateResult" (
      "id", "sessionId", "name", "email", "phone", "fileKey", "originalName",
      "fileSizeBytes", "mimeType", "rawResumeText", "totalScore", "skillScore",
      "experienceScore", "educationScore", "keywordScore", "rank",
      "matchedSkills", "missingSkills", "scoringRationale", "status", "errorMsg",
      "createdAt", "updatedAt"
    )
    VALUES ${placeholders.join(", ")}
    ${conflictClause}`,
    values
  );
  return res.rowCount ?? 0;
}

async function verifyTableParity(source, target, table, selectSql) {
  const srcRes = await source.query(selectSql);
  const tgtRes = await target.query(selectSql);

  const srcMap = new Map(srcRes.rows.map((r) => [r.id, hashRow(r)]));
  const tgtMap = new Map(tgtRes.rows.map((r) => [r.id, hashRow(r)]));

  const missingInTarget = [];
  const fieldMismatches = [];
  for (const [id, srcHash] of srcMap.entries()) {
    const tgtHash = tgtMap.get(id);
    if (!tgtHash) missingInTarget.push(id);
    else if (tgtHash !== srcHash) fieldMismatches.push(id);
  }

  const extraInTarget = [];
  for (const id of tgtMap.keys()) {
    if (!srcMap.has(id)) extraInTarget.push(id);
  }

  return {
    table,
    sourceCount: srcRes.rows.length,
    targetCount: tgtRes.rows.length,
    missingInTargetCount: missingInTarget.length,
    extraInTargetCount: extraInTarget.length,
    fieldMismatchCount: fieldMismatches.length,
    missingInTargetSample: missingInTarget.slice(0, 10),
    fieldMismatchSample: fieldMismatches.slice(0, 10),
  };
}

async function verifyIntegrity(source, target) {
  const sessionParity = await verifyTableParity(
    source,
    target,
    "Session",
    `SELECT "id", "status", "createdAt", "updatedAt" FROM "Session" ORDER BY "id" ASC`
  );
  const jdParity = await verifyTableParity(
    source,
    target,
    "JobDescription",
    `SELECT "id", "sessionId", "rawText", "title", "requiredSkills", "preferredSkills",
            "experienceYears", "educationLevel", "createdAt", "updatedAt"
     FROM "JobDescription" ORDER BY "id" ASC`
  );
  const candParity = await verifyTableParity(
    source,
    target,
    "CandidateResult",
    `SELECT "id", "sessionId", "name", "email", "phone", "fileKey", "originalName",
            "fileSizeBytes", "mimeType", "rawResumeText", "totalScore", "skillScore",
            "experienceScore", "educationScore", "keywordScore", "rank",
            "matchedSkills", "missingSkills", "scoringRationale", "status", "errorMsg",
            "createdAt", "updatedAt"
     FROM "CandidateResult" ORDER BY "id" ASC`
  );

  const orphanJdRes = await target.query(`
    SELECT COUNT(*)::int AS count
    FROM "JobDescription" jd
    LEFT JOIN "Session" s ON s."id" = jd."sessionId"
    WHERE s."id" IS NULL
  `);
  const orphanCandRes = await target.query(`
    SELECT COUNT(*)::int AS count
    FROM "CandidateResult" c
    LEFT JOIN "Session" s ON s."id" = c."sessionId"
    WHERE s."id" IS NULL
  `);

  const seqRes = await target.query(`
    SELECT sequencename
    FROM pg_sequences
    WHERE schemaname = 'public'
  `);

  return {
    tables: {
      Session: sessionParity,
      JobDescription: jdParity,
      CandidateResult: candParity,
    },
    orphanJobDescriptions: orphanJdRes.rows[0].count,
    orphanCandidateResults: orphanCandRes.rows[0].count,
    publicSequences: seqRes.rows.map((r) => r.sequencename),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sourceUrl = process.env.SOURCE_DATABASE_URL;
  const targetUrl = process.env.TARGET_DATABASE_URL || process.env.DIRECT_URL;

  if (!sourceUrl) {
    throw new Error("SOURCE_DATABASE_URL is required (existing Supabase Postgres URL).");
  }
  if (!targetUrl) {
    throw new Error(
      "TARGET_DATABASE_URL (or DIRECT_URL) is required (new Prisma Postgres direct URL)."
    );
  }
  if (sourceUrl === targetUrl) {
    throw new Error("SOURCE_DATABASE_URL and TARGET_DATABASE_URL must be different databases.");
  }

  console.log(`Source DB: ${redactConnectionSummary(sourceUrl)}`);
  console.log(`Target DB: ${redactConnectionSummary(targetUrl)}`);
  console.log(
    `Mode: ${opts.verifyOnly ? "VERIFY-ONLY" : opts.dryRun ? "DRY-RUN" : opts.upsert ? "MIGRATE (UPSERT)" : "MIGRATE (FRESH TARGET)"}`
  );

  const source = new Client({ connectionString: sourceUrl });
  const target = new Client({ connectionString: targetUrl });

  await source.connect();
  await target.connect();

  try {
    // Enforce read-only snapshot on source so original DB can never be modified
    await source.query("BEGIN TRANSACTION READ ONLY");
    await verifyTargetSchema(target);

    if (!opts.dryRun && !opts.verifyOnly && !opts.upsert) {
      const existingCounts = await Promise.all([
        fetchTableCount(target, "Session"),
        fetchTableCount(target, "JobDescription"),
        fetchTableCount(target, "CandidateResult"),
      ]);
      const totalExisting = existingCounts.reduce((a, b) => a + b, 0);
      if (totalExisting > 0) {
        throw new Error(
          `Target database already contains ${totalExisting} rows (Session=${existingCounts[0]}, JobDescription=${existingCounts[1]}, CandidateResult=${existingCounts[2]}). Re-run with --upsert to resume/sync safely without silent stale rows.`
        );
      }
    }

    const sessionsRes = await source.query(
      `SELECT "id", "status", "createdAt", "updatedAt" FROM "Session" ORDER BY "createdAt" ASC`
    );
    const jdsRes = await source.query(
      `SELECT "id", "sessionId", "rawText", "title", "requiredSkills", "preferredSkills",
              "experienceYears", "educationLevel", "createdAt", "updatedAt"
       FROM "JobDescription" ORDER BY "createdAt" ASC`
    );
    const candidatesRes = await source.query(
      `SELECT "id", "sessionId", "name", "email", "phone", "fileKey", "originalName",
              "fileSizeBytes", "mimeType", "rawResumeText", "totalScore", "skillScore",
              "experienceScore", "educationScore", "keywordScore", "rank",
              "matchedSkills", "missingSkills", "scoringRationale", "status", "errorMsg",
              "createdAt", "updatedAt"
       FROM "CandidateResult" ORDER BY "createdAt" ASC`
    );

    const affected = { Session: 0, JobDescription: 0, CandidateResult: 0 };

    if (!opts.dryRun && !opts.verifyOnly) {
      await target.query("BEGIN");
      try {
        for (let i = 0; i < sessionsRes.rows.length; i += opts.batchSize) {
          affected.Session += await insertBatchSessions(
            target,
            sessionsRes.rows.slice(i, i + opts.batchSize),
            opts.upsert
          );
        }
        for (let i = 0; i < jdsRes.rows.length; i += opts.batchSize) {
          affected.JobDescription += await insertBatchJobDescriptions(
            target,
            jdsRes.rows.slice(i, i + opts.batchSize),
            opts.upsert
          );
        }
        for (let i = 0; i < candidatesRes.rows.length; i += opts.batchSize) {
          affected.CandidateResult += await insertBatchCandidates(
            target,
            candidatesRes.rows.slice(i, i + opts.batchSize),
            opts.upsert
          );
        }
        await target.query("COMMIT");
      } catch (err) {
        await target.query("ROLLBACK");
        throw err;
      }
    }

    const verification = await verifyIntegrity(source, target);
    await source.query("COMMIT");

    const report = {
      timestamp: new Date().toISOString(),
      mode: opts.verifyOnly ? "verify-only" : opts.dryRun ? "dry-run" : opts.upsert ? "migrate-upsert" : "migrate",
      source: redactConnectionSummary(sourceUrl),
      target: redactConnectionSummary(targetUrl),
      sourceFetched: {
        Session: sessionsRes.rows.length,
        JobDescription: jdsRes.rows.length,
        CandidateResult: candidatesRes.rows.length,
      },
      affected,
      verification,
    };

    const outDir = path.dirname(opts.reportPath);
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(opts.reportPath, JSON.stringify(report, null, 2), "utf-8");

    console.log("Migration summary:", JSON.stringify(report, null, 2));
    console.log(`Report saved to ${opts.reportPath}`);

    const hasParityError = Object.values(verification.tables).some(
      (t) => t.missingInTargetCount > 0 || t.fieldMismatchCount > 0
    );
    if (
      !opts.dryRun &&
      (hasParityError ||
        verification.orphanJobDescriptions > 0 ||
        verification.orphanCandidateResults > 0)
    ) {
      process.exitCode = 1;
      console.error("Verification detected missing rows, field mismatches, or orphan foreign keys.");
    }
  } finally {
    await source.end().catch(() => {});
    await target.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("Database migration failed:", err.message || err);
  process.exit(1);
});
