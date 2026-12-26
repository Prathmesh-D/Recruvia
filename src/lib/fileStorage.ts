import { createHash } from "crypto";
import { BlobError, Bucket, type BlobInfo } from "@upstash/blob";

const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain; charset=utf-8",
};

type SignedReadUrlOptions = Parameters<Bucket["signedReadUrl"]>[1];

export class FileNotFoundError extends Error {
  constructor(fileKey: string) {
    super(`File not found in Upstash Blob: ${fileKey}`);
    this.name = "FileNotFoundError";
  }
}

let cachedToken: string | undefined;
let cachedBucket: Bucket | undefined;

function getBucket(): Bucket {
  const token = process.env.UPSTASH_BLOB_TOKEN;
  if (!token) {
    throw new Error(
      "UPSTASH_BLOB_TOKEN is not configured. Set it in your server environment."
    );
  }
  if (!cachedBucket || cachedToken !== token) {
    cachedBucket = new Bucket({ token });
    cachedToken = token;
  }
  return cachedBucket;
}

function assertSafeSegment(value: string, label: string): void {
  if (!value || value.includes("/") || value.includes("\\") || value.includes("..")) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
}

function assertSafeFileKey(fileKey: string): void {
  if (
    !fileKey ||
    fileKey.startsWith("/") ||
    fileKey.includes("\\") ||
    fileKey.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(`Invalid fileKey: "${fileKey}"`);
  }
}

export function resolveMimeType(ext: string, providedMimeType?: string): string {
  const normalizedExt = ext.toLowerCase().replace(/^\./, "");
  if (
    providedMimeType &&
    providedMimeType !== "application/octet-stream" &&
    /^[\w.+-]+\/[\w.+-]+/.test(providedMimeType)
  ) {
    return providedMimeType;
  }
  return MIME_BY_EXT[normalizedExt] || "application/octet-stream";
}

/**
 * Private Upstash Blob storage adapter.
 * Objects are stored at: {sessionId}/{fileId}.{ext}
 * Never exposes public URLs; reads use short-lived signed URLs or server-side streams.
 */
export const fileStorage = {
  /**
   * Upload a file buffer to a private Upstash Blob bucket with SHA-256 verification.
   */
  async save(
    sessionId: string,
    fileId: string,
    ext: string,
    buffer: Buffer,
    contentType?: string
  ): Promise<string> {
    assertSafeSegment(sessionId, "sessionId");
    assertSafeSegment(fileId, "fileId");
    const cleanExt = ext.toLowerCase().replace(/^\./, "");
    assertSafeSegment(cleanExt, "extension");

    if (buffer.byteLength > MAX_FILE_SIZE_BYTES) {
      throw new Error(`File exceeds maximum allowed size of ${MAX_FILE_SIZE_BYTES} bytes.`);
    }

    const fileKey = `${sessionId}/${fileId}.${cleanExt}`;
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const resolvedContentType = resolveMimeType(cleanExt, contentType);

    await getBucket().put(fileKey, buffer, {
      contentType: resolvedContentType,
      cache: "no-store",
      maxSize: MAX_FILE_SIZE_BYTES,
      sha256,
    });

    return fileKey;
  },

  /**
   * Read a private file from Upstash Blob as a Buffer (server-side only).
   */
  async read(fileKey: string): Promise<Buffer> {
    assertSafeFileKey(fileKey);

    try {
      const download = await getBucket().get(fileKey);
      const arrayBuffer = await new Response(download.body).arrayBuffer();
      return Buffer.from(arrayBuffer);
    } catch (error) {
      if (BlobError.is(error) && error.code === "not_found") {
        throw new FileNotFoundError(fileKey);
      }
      throw error;
    }
  },

  /**
   * Generate a short-lived signed read URL for an existing private object.
   * Upstash Blob caps signed read URL lifetimes at 10 minutes (default 5m).
   */
  async getSignedReadUrl(
    fileKey: string,
    options: SignedReadUrlOptions = {}
  ): Promise<{ url: string; expiresAt: Date }> {
    assertSafeFileKey(fileKey);

    const bucket = getBucket();
    const present = await bucket.exists(fileKey);
    if (!present) {
      throw new FileNotFoundError(fileKey);
    }

    return bucket.signedReadUrl(fileKey, {
      expiresIn: options.expiresIn ?? "5m",
      ...(options.downloadAs ? { downloadAs: options.downloadAs } : {}),
      ...(options.contentType ? { contentType: options.contentType } : {}),
    });
  },

  /**
   * Delete a file from Upstash Blob. Missing files are treated as success.
   */
  async delete(fileKey: string): Promise<void> {
    assertSafeFileKey(fileKey);
    await getBucket().del(fileKey);
  },

  /**
   * Check if a file exists in Upstash Blob.
   */
  async exists(fileKey: string): Promise<boolean> {
    assertSafeFileKey(fileKey);
    return getBucket().exists(fileKey);
  },

  /**
   * Retrieve object metadata (size, etag, contentType) without downloading bytes.
   */
  async info(fileKey: string): Promise<BlobInfo> {
    assertSafeFileKey(fileKey);
    try {
      return await getBucket().info(fileKey);
    } catch (error) {
      if (BlobError.is(error) && error.code === "not_found") {
        throw new FileNotFoundError(fileKey);
      }
      throw error;
    }
  },
};
