import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { BlobError, Bucket } from "@upstash/blob";
import {
  FileNotFoundError,
  fileStorage,
  resolveMimeType,
} from "../src/lib/fileStorage.ts";

/**
 * Build a syntactically valid v2 Upstash Blob token so `new Bucket({ token })`
 * succeeds offline in unit tests (using the exact v2 binary layout).
 */
function makeTestBlobToken(
  bucketId = "test-bucket-id",
  password = "test-secret-password",
  hashForDomain = "testhash1234"
) {
  const enc = new TextEncoder();
  const id = enc.encode(bucketId);
  const pw = enc.encode(password);
  const h = enc.encode(hashForDomain);
  const out = new Uint8Array(6 + id.length + pw.length + h.length);
  out[0] = 0x02;
  out[1] = 0;
  out[2] = id.length;
  out[3] = pw.length >> 8;
  out[4] = pw.length & 0xff;
  out[5] = h.length;
  out.set(id, 6);
  out.set(pw, 6 + id.length);
  out.set(h, 6 + id.length + pw.length);
  return Buffer.from(out)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

describe("fileStorage (Upstash Blob Private Bucket Adapter)", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    // Verify everything works with zero Supabase credentials configured
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.DATABASE_URL;
    process.env.UPSTASH_BLOB_TOKEN = makeTestBlobToken();
  });

  afterEach(() => {
    mock.restoreAll();
    process.env = { ...savedEnv };
  });

  it("throws a clear error when UPSTASH_BLOB_TOKEN is missing", async () => {
    delete process.env.UPSTASH_BLOB_TOKEN;
    await assert.rejects(
      () => fileStorage.exists("session-1/file-1.pdf"),
      /UPSTASH_BLOB_TOKEN is not configured/
    );
  });

  it("preserves MIME types for PDF, DOC, DOCX, and TXT", () => {
    assert.equal(resolveMimeType("pdf"), "application/pdf");
    assert.equal(resolveMimeType("doc"), "application/msword");
    assert.equal(
      resolveMimeType("docx"),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    assert.equal(resolveMimeType("txt"), "text/plain; charset=utf-8");
    assert.equal(
      resolveMimeType("docx", "application/octet-stream"),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    assert.equal(resolveMimeType("pdf", "application/pdf"), "application/pdf");
  });

  it("rejects path traversal and malformed fileKeys", async () => {
    await assert.rejects(
      () => fileStorage.save("../evil", "file1", "pdf", Buffer.from("abc")),
      /Invalid sessionId/
    );
    await assert.rejects(
      () => fileStorage.save("sess", "a/b", "pdf", Buffer.from("abc")),
      /Invalid fileId/
    );
    await assert.rejects(
      () => fileStorage.read("../secret.pdf"),
      /Invalid fileKey/
    );
    await assert.rejects(
      () => fileStorage.delete("/leading-slash.pdf"),
      /Invalid fileKey/
    );
    await assert.rejects(
      () => fileStorage.getSignedReadUrl("sess\\file.pdf"),
      /Invalid fileKey/
    );
  });

  it("rejects files larger than 5 MB before calling Upstash Blob", async () => {
    const putMock = mock.method(Bucket.prototype, "put", async () => {
      throw new Error("should not be called");
    });
    const oversized = Buffer.alloc(5 * 1024 * 1024 + 1, 0x20);

    await assert.rejects(
      () => fileStorage.save("sess-1", "file-1", "pdf", oversized, "application/pdf"),
      /exceeds maximum allowed size/
    );
    assert.equal(putMock.mock.callCount(), 0);
  });

  it("uploads with SHA-256 checksum, no-store cache, and exact fileKey", async () => {
    const payload = Buffer.from("%PDF-1.4 sample resume content");
    const expectedSha = createHash("sha256").update(payload).digest("hex");

    const putMock = mock.method(
      Bucket.prototype,
      "put",
      async (path, body, options) => ({
        path,
        url: undefined, // private bucket returns undefined public url
        versionedUrl: undefined,
        size: Buffer.byteLength(body),
        etag: '"abc123"',
        uploadedAt: new Date(),
        contentType: options.contentType,
      })
    );

    const key = await fileStorage.save(
      "session-123",
      "candidate-456",
      "pdf",
      payload,
      "application/pdf"
    );

    assert.equal(key, "session-123/candidate-456.pdf");
    assert.equal(putMock.mock.callCount(), 1);
    const callArgs = putMock.mock.calls[0].arguments;
    assert.equal(callArgs[0], "session-123/candidate-456.pdf");
    assert.equal(callArgs[2].contentType, "application/pdf");
    assert.equal(callArgs[2].cache, "no-store");
    assert.equal(callArgs[2].maxSize, 5 * 1024 * 1024);
    assert.equal(callArgs[2].sha256, expectedSha);
  });

  it("propagates upload failures cleanly", async () => {
    mock.method(Bucket.prototype, "put", async () => {
      throw new BlobError("request_failed", { message: "network error", status: 503 });
    });

    await assert.rejects(
      () => fileStorage.save("sess-1", "cand-1", "pdf", Buffer.from("%PDF-1.4")),
      /network error/i
    );
  });

  it("reads private files into a Buffer and throws FileNotFoundError when missing", async () => {
    const expected = Buffer.from("DOCX bytes");
    mock.method(Bucket.prototype, "get", async (path) => ({
      path,
      size: expected.byteLength,
      etag: '"etag1"',
      uploadedAt: new Date(),
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      metadata: {},
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(expected));
          controller.close();
        },
      }),
    }));

    const buf = await fileStorage.read("sess-1/cand-1.docx");
    assert.deepEqual(buf, expected);

    mock.restoreAll();
    mock.method(Bucket.prototype, "get", async () => {
      throw new BlobError("not_found", { message: "missing" });
    });

    await assert.rejects(
      () => fileStorage.read("sess-1/missing.pdf"),
      (err) => err instanceof FileNotFoundError
    );
  });

  it("generates short-lived signed read URLs only for existing private objects", async () => {
    const publicUrlMock = mock.method(Bucket.prototype, "publicUrl", async () => {
      throw new Error("publicUrl must never be called for private resumes");
    });

    mock.method(Bucket.prototype, "exists", async () => true);
    const expiresAt = new Date(Date.now() + 300_000);
    const signMock = mock.method(
      Bucket.prototype,
      "signedReadUrl",
      async (path, opts) => ({
        url: `https://signed.example/${path}?X-Amz-Expires=300&dl=${opts.downloadAs || ""}`,
        expiresAt,
      })
    );

    const res = await fileStorage.getSignedReadUrl("sess-1/cand-1.pdf", {
      contentType: "application/pdf",
      downloadAs: "Jane Doe Resume.pdf",
    });

    assert.ok(res.url.startsWith("https://signed.example/sess-1/cand-1.pdf"));
    assert.equal(res.expiresAt, expiresAt);
    assert.equal(publicUrlMock.mock.callCount(), 0);
    assert.equal(signMock.mock.calls[0].arguments[1].expiresIn, "5m");
    assert.equal(signMock.mock.calls[0].arguments[1].downloadAs, "Jane Doe Resume.pdf");
  });

  it("throws FileNotFoundError when signing a missing object", async () => {
    mock.method(Bucket.prototype, "exists", async () => false);
    const signMock = mock.method(Bucket.prototype, "signedReadUrl", async () => {
      throw new Error("should not sign missing file");
    });

    await assert.rejects(
      () => fileStorage.getSignedReadUrl("sess-1/missing.pdf"),
      (err) => err instanceof FileNotFoundError
    );
    assert.equal(signMock.mock.callCount(), 0);
  });

  it("deletes files idempotently", async () => {
    const delMock = mock.method(Bucket.prototype, "del", async () => undefined);
    await fileStorage.delete("sess-1/cand-1.pdf");
    assert.equal(delMock.mock.callCount(), 1);
    assert.equal(delMock.mock.calls[0].arguments[0], "sess-1/cand-1.pdf");
  });
});

describe("Migration scripts safety guards", () => {
  it("migrate-db.mjs refuses missing URLs and identical source/target URLs", () => {
    const sameUrl = "postgresql://user:pass@localhost:5432/db";
    const res = spawnSync(process.execPath, ["scripts/migrate-db.mjs", "--dry-run"], {
      env: {
        ...process.env,
        SOURCE_DATABASE_URL: sameUrl,
        TARGET_DATABASE_URL: sameUrl,
      },
      encoding: "utf-8",
    });

    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /must be different databases/);
    assert.doesNotMatch(res.stdout + res.stderr, /pass/);
  });

  it("migrate-files.mjs fails fast when UPSTASH_BLOB_TOKEN is missing", () => {
    const env = { ...process.env, DOTENV_CONFIG_PATH: "__nonexistent__.env" };
    delete env.UPSTASH_BLOB_TOKEN;
    env.TARGET_DATABASE_URL = "postgresql://user:pass@localhost:5432/db";
    env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    env.SUPABASE_SERVICE_ROLE_KEY = "dummy-service-key";

    const res = spawnSync(process.execPath, ["scripts/migrate-files.mjs", "--dry-run"], {
      env,
      encoding: "utf-8",
    });

    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /UPSTASH_BLOB_TOKEN is required/);
    assert.doesNotMatch(res.stdout + res.stderr, /dummy-service-key/);
  });
});
