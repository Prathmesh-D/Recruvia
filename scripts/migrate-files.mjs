#!/usr/bin/env node
/**
 * Safe, idempotent resume file migration script:
 * Supabase Storage (read-only source) -> Upstash Blob Private Bucket (target)
 *
 * - Never deletes or modifies original Supabase files.
 * - Never modifies database fileKey records (preserves 1:1 fileKeys).
 * - Identifies unreferenced objects in the Supabase bucket separately.
 * - Verifies uploaded size and SHA-256 checksum (plus optional --deep-verify download check).
 *
 * Usage:
 *   node scripts/migrate-files.mjs [--dry-run] [--verify-only] [--deep-verify] [--batch-size=10] [--concurrency=3] [--retries=4] [--report=migration-reports/file-migration-report.json]
 */

import "dotenv/config";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { createClient } from "@supabase/supabase-js";
import { BlobError, Bucket } from "@upstash/blob";

const { Client } = pg;

const MIME_BY_EXT = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain; charset=utf-8",
};

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    verifyOnly: false,
    deepVerify: false,
    batchSize: 10,
    concurrency: 3,
    retries: 4,
    reportPath: "migration-reports/file-migration-report.json",
  };

  for (const arg of argv) {
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--verify-only") opts.verifyOnly = true;
    else if (arg === "--deep-verify") opts.deepVerify = true;
    else if (arg.startsWith("--batch-size=")) {
      const val = Number.parseInt(arg.slice("--batch-size=".length), 10);
      if (Number.isFinite(val) && val > 0) opts.batchSize = val;
    } else if (arg.startsWith("--concurrency=")) {
      const val = Number.parseInt(arg.slice("--concurrency=".length), 10);
      if (Number.isFinite(val) && val > 0) opts.concurrency = val;
    } else if (arg.startsWith("--retries=")) {
      const val = Number.parseInt(arg.slice("--retries=".length), 10);
      if (Number.isFinite(val) && val >= 0) opts.retries = val;
    } else if (arg.startsWith("--report=")) {
      opts.reportPath = arg.slice("--report=".length);
    }
  }
  return opts;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableError(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  const status = err?.status || err?.statusCode || err?.cause?.status;
  if (status === 429 || (typeof status === "number" && status >= 500)) return true;
  if (BlobError.is(err) && ["rate_limited", "request_failed", "not_ready"].includes(err.code)) {
    return true;
  }
  return (
    msg.includes("429") ||
    msg.includes("rate limit") ||
    msg.includes("timeout") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("fetch failed")
  );
}

async function withRetry(fn, maxRetries, label) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !isRetryableError(err)) {
        throw err;
      }
      const backoffMs =
        Math.min(15_000, 500 * Math.pow(2, attempt)) + Math.floor(Math.random() * 250);
      console.warn(
        `[retry ${attempt + 1}/${maxRetries}] ${label}: ${err.message || err}. Waiting ${backoffMs}ms...`
      );
      await sleep(backoffMs);
      attempt++;
    }
  }
}

function resolveMimeType(fileKey, dbMimeType) {
  if (dbMimeType && dbMimeType !== "application/octet-stream") {
    return dbMimeType;
  }
  const ext = path.extname(fileKey).toLowerCase().replace(/^\./, "");
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

function cleanEtag(etag) {
  return (etag || "").replace(/^W\//i, "").replace(/"/g, "").toLowerCase();
}

async function listAllSupabaseObjects(supabase, bucketName, retries, prefix = "") {
  const objects = [];
  let offset = 0;
  const limit = 1000;

  while (true) {
    const data = await withRetry(
      async () => {
        const res = await supabase.storage
          .from(bucketName)
          .list(prefix, { limit, offset, sortBy: { column: "name", order: "asc" } });
        if (res.error) {
          throw new Error(
            `Failed to list Supabase bucket "${bucketName}" prefix "${prefix}": ${res.error.message}`
          );
        }
        return res.data || [];
      },
      retries,
      `list(${prefix || "/"})`
    );

    if (data.length === 0) break;

    for (const entry of data) {
      const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      // Folder entries in Supabase storage list have id === null
      if (entry.id === null) {
        const nested = await listAllSupabaseObjects(supabase, bucketName, retries, fullPath);
        objects.push(...nested);
      } else {
        objects.push({
          key: fullPath,
          size: entry.metadata?.size ?? null,
          updatedAt: entry.updated_at ?? null,
        });
      }
    }

    if (data.length < limit) break;
    offset += limit;
  }

  return objects;
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function next() {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current], current);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

function resolveDbConfig() {
  const candidates = [
    ["TARGET_DATABASE_URL", process.env.TARGET_DATABASE_URL],
    ["DIRECT_URL", process.env.DIRECT_URL],
    ["SOURCE_DATABASE_URL", process.env.SOURCE_DATABASE_URL],
    ["DATABASE_URL", process.env.DATABASE_URL],
  ];
  for (const [name, value] of candidates) {
    if (value) return { name, value };
  }
  return null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const dbConfig = resolveDbConfig();
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const upstashToken = process.env.UPSTASH_BLOB_TOKEN;
  const supabaseBucket = process.env.SUPABASE_BUCKET || "resumes";

  if (!dbConfig) {
    throw new Error(
      "Database URL (TARGET_DATABASE_URL, DIRECT_URL, SOURCE_DATABASE_URL, or DATABASE_URL) is required."
    );
  }
  if (!supabaseUrl || !supabaseKey) {
    throw new Error(
      "NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required to read source files."
    );
  }
  if (!upstashToken) {
    throw new Error("UPSTASH_BLOB_TOKEN is required for the target private Upstash Blob bucket.");
  }

  const dbClient = new Client({ connectionString: dbConfig.value });
  const supabase = createClient(supabaseUrl, supabaseKey);
  const upstash = new Bucket({ token: upstashToken });

  await dbClient.connect();

  try {
    console.log(
      `Mode: ${opts.verifyOnly ? "VERIFY-ONLY" : opts.dryRun ? "DRY-RUN" : "MIGRATE"}${opts.deepVerify ? " (DEEP-VERIFY)" : ""} | DB source env: ${dbConfig.name} | batch=${opts.batchSize} concurrency=${opts.concurrency}`
    );

    // 1. Read DB file references (read-only)
    const dbRes = await dbClient.query(`
      SELECT "id", "sessionId", "fileKey", "originalName", "fileSizeBytes", "mimeType"
      FROM "CandidateResult"
      ORDER BY "createdAt" ASC
    `);
    const dbRows = dbRes.rows;
    const dbFileKeySet = new Set(dbRows.map((r) => r.fileKey));
    console.log(`Found ${dbRows.length} CandidateResult file references in PostgreSQL.`);

    // 2. Inventory Supabase Storage bucket to detect unreferenced/orphaned objects
    const supabaseObjects = await listAllSupabaseObjects(supabase, supabaseBucket, opts.retries);
    const supabaseObjectMap = new Map(supabaseObjects.map((o) => [o.key, o]));
    const unreferencedInDatabase = supabaseObjects
      .filter((o) => !dbFileKeySet.has(o.key))
      .map((o) => ({ key: o.key, size: o.size, updatedAt: o.updatedAt }));

    console.log(
      `Found ${supabaseObjects.length} objects in Supabase bucket "${supabaseBucket}" (${unreferencedInDatabase.length} unreferenced in DB).`
    );

    const migrationRecords = [];

    // 3. Process DB-referenced files in batches
    for (let i = 0; i < dbRows.length; i += opts.batchSize) {
      const batch = dbRows.slice(i, i + opts.batchSize);
      console.log(
        `Processing batch ${Math.floor(i / opts.batchSize) + 1}/${Math.ceil(dbRows.length / opts.batchSize) || 1} (${batch.length} files)...`
      );

      const batchResults = await runPool(batch, opts.concurrency, async (row) => {
        const baseRecord = {
          candidateId: row.id,
          sessionId: row.sessionId,
          fileKey: row.fileKey,
          originalName: row.originalName,
          dbFileSizeBytes: row.fileSizeBytes,
        };

        try {
          let existingInfo = null;
          try {
            existingInfo = await withRetry(
              () => upstash.info(row.fileKey),
              opts.retries,
              `info(${row.fileKey})`
            );
          } catch (err) {
            if (!BlobError.is(err) || err.code !== "not_found") {
              throw err;
            }
          }

          const inSupabase = supabaseObjectMap.has(row.fileKey);

          if (opts.verifyOnly) {
            if (!existingInfo) {
              return { ...baseRecord, status: "missing_in_upstash", inSupabase };
            }
            if (existingInfo.size !== row.fileSizeBytes) {
              return {
                ...baseRecord,
                status: "size_mismatch",
                upstashSize: existingInfo.size,
                etag: existingInfo.etag,
                inSupabase,
              };
            }
            if (opts.deepVerify) {
              const upstashDownload = await withRetry(
                async () => {
                  const res = await upstash.get(row.fileKey);
                  return Buffer.from(await new Response(res.body).arrayBuffer());
                },
                opts.retries,
                `get-upstash(${row.fileKey})`
              );
              const upstashSha = createHash("sha256").update(upstashDownload).digest("hex");

              if (inSupabase) {
                const supabaseDownload = await withRetry(async () => {
                  const { data, error } = await supabase.storage
                    .from(supabaseBucket)
                    .download(row.fileKey);
                  if (error || !data) {
                    throw new Error(error?.message || "Supabase returned empty data");
                  }
                  return Buffer.from(await data.arrayBuffer());
                }, opts.retries, `download-verify(${row.fileKey})`);
                const supabaseSha = createHash("sha256").update(supabaseDownload).digest("hex");

                if (
                  upstashDownload.byteLength !== supabaseDownload.byteLength ||
                  upstashSha !== supabaseSha
                ) {
                  return {
                    ...baseRecord,
                    status: "checksum_mismatch",
                    upstashSize: upstashDownload.byteLength,
                    supabaseSize: supabaseDownload.byteLength,
                    upstashSha256: upstashSha,
                    supabaseSha256: supabaseSha,
                  };
                }
              }

              return {
                ...baseRecord,
                status: "verified",
                upstashSize: upstashDownload.byteLength,
                sha256: upstashSha,
                etag: existingInfo.etag,
                inSupabase,
              };
            }
            return {
              ...baseRecord,
              status: "verified",
              upstashSize: existingInfo.size,
              sha256: existingInfo.metadata?.sha256 ?? null,
              etag: existingInfo.etag,
              inSupabase,
            };
          }

          if (opts.dryRun) {
            return {
              ...baseRecord,
              status: existingInfo
                ? "would_skip_existing"
                : inSupabase
                ? "would_migrate"
                : "missing_in_supabase",
              upstashSize: existingInfo?.size ?? null,
              inSupabase,
            };
          }

          // Fast skip only if Upstash already has matching size AND recorded sha256 metadata
          if (
            !opts.deepVerify &&
            existingInfo &&
            existingInfo.size === row.fileSizeBytes &&
            existingInfo.metadata?.sha256
          ) {
            return {
              ...baseRecord,
              status: "skipped_already_verified",
              upstashSize: existingInfo.size,
              sha256: existingInfo.metadata.sha256,
              etag: existingInfo.etag,
            };
          }

          if (!inSupabase) {
            return {
              ...baseRecord,
              status: "missing_in_supabase",
              inSupabase: false,
            };
          }

          // Download from Supabase Storage
          const downloadedBuffer = await withRetry(async () => {
            const { data, error } = await supabase.storage
              .from(supabaseBucket)
              .download(row.fileKey);
            if (error || !data) {
              throw new Error(error?.message || "Supabase returned empty data");
            }
            return Buffer.from(await data.arrayBuffer());
          }, opts.retries, `download(${row.fileKey})`);

          const sha256 = createHash("sha256").update(downloadedBuffer).digest("hex");
          const md5 = createHash("md5").update(downloadedBuffer).digest("hex");
          const contentType = resolveMimeType(row.fileKey, row.mimeType);

          // Verify existing object against actual source bytes (size + metadata sha256 or ETag MD5)
          if (
            existingInfo &&
            existingInfo.size === downloadedBuffer.byteLength &&
            (existingInfo.metadata?.sha256 === sha256 || cleanEtag(existingInfo.etag) === md5)
          ) {
            return {
              ...baseRecord,
              status: "skipped_already_verified",
              upstashSize: existingInfo.size,
              actualBytes: downloadedBuffer.byteLength,
              sha256,
              etag: existingInfo.etag,
            };
          }

          // Upload to Upstash Blob with server-side SHA-256 verification and sha256 metadata
          const uploaded = await withRetry(
            () =>
              upstash.put(row.fileKey, downloadedBuffer, {
                contentType,
                cache: "no-store",
                metadata: { sha256 },
                sha256,
              }),
            opts.retries,
            `put(${row.fileKey})`
          );

          // Verify stored size and metadata via info()
          const verifiedInfo = await withRetry(
            () => upstash.info(row.fileKey),
            opts.retries,
            `verify(${row.fileKey})`
          );

          if (verifiedInfo.size !== downloadedBuffer.byteLength) {
            throw new Error(
              `Size verification mismatch after upload: expected ${downloadedBuffer.byteLength}, got ${verifiedInfo.size}`
            );
          }

          if (opts.deepVerify) {
            const upstashBytes = await withRetry(
              async () => {
                const res = await upstash.get(row.fileKey);
                return Buffer.from(await new Response(res.body).arrayBuffer());
              },
              opts.retries,
              `deep-verify(${row.fileKey})`
            );
            const roundTripSha = createHash("sha256").update(upstashBytes).digest("hex");
            if (roundTripSha !== sha256) {
              throw new Error(`Deep-verify SHA-256 mismatch: expected ${sha256}, got ${roundTripSha}`);
            }
          }

          return {
            ...baseRecord,
            status: "migrated",
            actualBytes: downloadedBuffer.byteLength,
            upstashSize: verifiedInfo.size,
            sha256,
            etag: uploaded.etag,
          };
        } catch (err) {
          return {
            ...baseRecord,
            status: "failed",
            error: err?.message || String(err),
          };
        }
      });

      migrationRecords.push(...batchResults);
    }

    const summary = {
      totalDbFiles: dbRows.length,
      migrated: migrationRecords.filter((r) => r.status === "migrated").length,
      skippedAlreadyVerified: migrationRecords.filter(
        (r) => r.status === "skipped_already_verified"
      ).length,
      verified: migrationRecords.filter((r) => r.status === "verified").length,
      failed: migrationRecords.filter((r) => r.status === "failed").length,
      missingInSupabase: migrationRecords.filter(
        (r) => r.status === "missing_in_supabase"
      ).length,
      missingInUpstash: migrationRecords.filter(
        (r) => r.status === "missing_in_upstash"
      ).length,
      sizeMismatch: migrationRecords.filter((r) => r.status === "size_mismatch").length,
      checksumMismatch: migrationRecords.filter((r) => r.status === "checksum_mismatch").length,
      unreferencedInDatabaseCount: unreferencedInDatabase.length,
    };

    const report = {
      timestamp: new Date().toISOString(),
      mode: opts.verifyOnly ? "verify-only" : opts.dryRun ? "dry-run" : "migrate",
      deepVerify: opts.deepVerify,
      supabaseBucket,
      summary,
      unreferencedInDatabase,
      records: migrationRecords,
    };

    const outDir = path.dirname(opts.reportPath);
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(opts.reportPath, JSON.stringify(report, null, 2), "utf-8");

    console.log("File migration summary:", JSON.stringify(summary, null, 2));
    console.log(`Report saved to ${opts.reportPath}`);

    if (
      summary.failed > 0 ||
      summary.missingInSupabase > 0 ||
      summary.missingInUpstash > 0 ||
      summary.sizeMismatch > 0 ||
      summary.checksumMismatch > 0
    ) {
      process.exitCode = 1;
    }
  } finally {
    await dbClient.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("File migration failed:", err.message || err);
  process.exit(1);
});
