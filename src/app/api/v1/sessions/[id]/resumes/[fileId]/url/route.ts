import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { FileNotFoundError, fileStorage } from "@/lib/fileStorage";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; fileId: string }> }
) {
  try {
    const { id: sessionId, fileId } = await params;

    const candidate = await prisma.candidateResult.findUnique({
      where: {
        id: fileId,
        sessionId,
      },
    });

    if (!candidate || !candidate.fileKey) {
      return NextResponse.json({ error: "File not found" }, { status: 404 });
    }

    const requestUrl = new URL(request.url);
    const forceDownload = requestUrl.searchParams.get("download") === "1";

    // Generate a short-lived signed URL (5 minutes) from our private Upstash Blob bucket
    const { url } = await fileStorage.getSignedReadUrl(candidate.fileKey, {
      expiresIn: "5m",
      contentType: candidate.mimeType || undefined,
      ...(forceDownload ? { downloadAs: candidate.originalName } : {}),
    });

    return NextResponse.redirect(url, {
      status: 302,
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate",
        Pragma: "no-cache",
        "Referrer-Policy": "no-referrer",
      },
    });
  } catch (error) {
    if (error instanceof FileNotFoundError) {
      return NextResponse.json({ error: "File not found" }, { status: 404 });
    }
    console.error(
      "Error generating file URL:",
      error instanceof Error ? error.message : "Unknown error"
    );
    return NextResponse.json(
      { error: "Failed to generate secure URL for file" },
      { status: 500 }
    );
  }
}
