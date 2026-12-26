import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { fileStorage, resolveMimeType } from "@/lib/fileStorage";
import { extractText } from "@/lib/fileParser";
import { v4 as uuidv4, validate as isUuid } from "uuid";

const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

class ClientValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientValidationError";
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: sessionId } = await params;

    // Verify session exists
    const session = await prisma.session.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      return NextResponse.json(
        { error: { code: "NOT_FOUND", message: "Session not found." } },
        { status: 404 }
      );
    }

    const formData = await request.formData();
    const files = formData.getAll("files") as File[];
    const fileIds = formData.getAll("fileIds") as string[];

    if (!files || files.length === 0) {
      return NextResponse.json(
        { error: { code: "BAD_REQUEST", message: "No files provided." } },
        { status: 400 }
      );
    }

    const results = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      try {
        if (file.size > MAX_FILE_SIZE_BYTES) {
          throw new ClientValidationError("File too large — max 5 MB.");
        }

        const buffer = Buffer.from(await file.arrayBuffer());

        if (buffer.byteLength > MAX_FILE_SIZE_BYTES) {
          throw new ClientValidationError("File too large — max 5 MB.");
        }

        // Validate magic bytes to prevent MIME spoofing
        const { fileTypeFromBuffer } = await import("file-type");
        const fileTypeResult = await fileTypeFromBuffer(buffer);

        if (!fileTypeResult || !["pdf", "docx", "doc"].includes(fileTypeResult.ext)) {
          throw new ClientValidationError(
            `Invalid or unsupported file type. Expected PDF or DOCX, got ${fileTypeResult?.ext || "unknown"}`
          );
        }

        const rawProvidedId = fileIds[i]?.trim();
        if (rawProvidedId && !isUuid(rawProvidedId)) {
          throw new ClientValidationError("Invalid file identifier.");
        }
        const fileId = rawProvidedId || uuidv4();

        const ext = fileTypeResult.ext; // Safely use the verified extension
        // Derive canonical MIME type from verified magic bytes (never trust spoofable client file.type)
        const canonicalMimeType = resolveMimeType(ext);

        // Extract text — this is what drives AI scoring
        let rawText: string;
        try {
          rawText = await extractText(buffer, canonicalMimeType);
        } catch {
          throw new ClientValidationError("Failed to extract text from resume file.");
        }

        const existingCandidate = await prisma.candidateResult.findUnique({
          where: { id: fileId },
          select: { id: true, sessionId: true },
        });

        if (existingCandidate && existingCandidate.sessionId !== sessionId) {
          throw new ClientValidationError("File ID belongs to a different session.");
        }

        // Upload to private Upstash Blob bucket first; abort before DB write on failure
        const fileKey = await fileStorage.save(
          sessionId,
          fileId,
          ext,
          buffer,
          canonicalMimeType
        );

        // Upsert DB record using idempotency key; clean up newly uploaded blob if DB fails
        let candidate;
        try {
          candidate = await prisma.candidateResult.upsert({
            where: { id: fileId },
            update: {},
            create: {
              id: fileId,
              sessionId,
              originalName: file.name,
              fileSizeBytes: buffer.byteLength,
              mimeType: canonicalMimeType,
              fileKey,
              rawResumeText: rawText,
              status: "PENDING",
            },
          });
        } catch (dbErr) {
          if (!existingCandidate) {
            await fileStorage.delete(fileKey).catch((cleanupErr) => {
              console.error(
                `Failed to clean up Upstash Blob object ${fileKey} after DB failure:`,
                cleanupErr instanceof Error ? cleanupErr.message : "Unknown error"
              );
            });
          }
          throw dbErr;
        }

        results.push({
          fileId: candidate.id,
          filename: file.name,
          status: "success",
        });
      } catch (error: unknown) {
        const isClientErr = error instanceof ClientValidationError;
        console.error(
          `Failed to process ${file.name}:`,
          error instanceof Error ? error.message : "Unknown error"
        );
        results.push({
          filename: file.name,
          status: "error",
          error: isClientErr ? error.message : "Failed to store or process resume.",
        });
      }
    }

    return NextResponse.json({ uploaded: results }, { status: 200 });
  } catch (error) {
    console.error(
      "Resume upload error:",
      error instanceof Error ? error.message : "Unknown error"
    );
    return NextResponse.json(
      { error: { code: "UPLOAD_FAILED", message: "Failed to upload resumes." } },
      { status: 500 }
    );
  }
}
