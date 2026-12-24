import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({
  getServerSession: vi.fn(),
}));

vi.mock("@/app/lib/auth/options", () => ({
  authOptions: {},
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    user: {
      findFirst: vi.fn(),
    },
    demo: {
      findUnique: vi.fn(),
    },
    videoJob: {
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock("@/app/lib/gcpWorker", () => ({
  invokeGcpSubtitles: vi.fn(),
}));

vi.mock("@/app/lib/audio/rateLimit", () => ({
  isRateLimited: vi.fn(),
}));

vi.mock("groq-sdk", () => ({
  default: class MockGroq {},
}));

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: vi.fn(),
  };
});

import { getServerSession } from "next-auth";
import { prisma } from "@/app/lib/prisma";
import { invokeGcpSubtitles } from "@/app/lib/gcpWorker";
import { isRateLimited } from "@/app/lib/audio/rateLimit";
import { after } from "next/server";
import { POST } from "./route";

function makePostRequest(
  body: unknown,
  extraHeaders: Record<string, string> = {}
): NextRequest {
  return new NextRequest("http://localhost:3000/api/subtitles/create", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });
}

describe("POST /api/subtitles/create URL security", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getServerSession).mockResolvedValue({
      user: { id: "u-1", email: "test@example.com" },
    } as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: "u-1" } as never);
    vi.mocked(prisma.videoJob.create).mockResolvedValue({ id: "job-1" } as never);
    vi.mocked(isRateLimited).mockResolvedValue(false);
  });

  it("returns 401 when unauthenticated", async () => {
    vi.mocked(getServerSession).mockResolvedValue(null);

    const res = await POST(makePostRequest({ videoUrl: "https://example.com/v.mp4" }));
    expect(res.status).toBe(401);
    expect(prisma.videoJob.create).not.toHaveBeenCalled();
  });

  it.each([
    "http://localhost/v.mp4",
    "http://127.0.0.1/v.mp4",
    "http://169.254.169.254/latest/meta-data",
    "http://10.0.0.5/v.mp4",
    "http://192.168.1.1/v.mp4",
    "http://metadata/v.mp4",
  ])("rejects unsafe videoUrl %s before creating a job", async (videoUrl) => {
    const res = await POST(makePostRequest({ videoUrl }));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe("Unsafe videoUrl");
    expect(prisma.videoJob.create).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
    expect(invokeGcpSubtitles).not.toHaveBeenCalled();
  });

  it("creates a job for a safe public URL", async () => {
    const res = await POST(makePostRequest({ videoUrl: "https://example.com/v.mp4" }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ success: true, jobId: "job-1" });
    expect(prisma.videoJob.create).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
    expect(invokeGcpSubtitles).not.toHaveBeenCalled();
  });

  it("returns 429 before creating a job or dispatching transcription", async () => {
    vi.mocked(isRateLimited).mockResolvedValue(true);

    const res = await POST(makePostRequest({ videoUrl: "https://example.com/v.mp4" }));

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: "Too many subtitle requests. Please try again shortly.",
    });
    expect(isRateLimited).toHaveBeenCalledWith("subtitles-create:u-1", 10, 10 * 60, true);
    expect(prisma.videoJob.create).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
    expect(invokeGcpSubtitles).not.toHaveBeenCalled();
  });
  it("rejects worker requests without userId or demoId", async () => {
    vi.stubEnv("CALLBACK_SECRET", "test-worker-secret");

    const res = await POST(
      makePostRequest(
        { videoUrl: "https://example.com/v.mp4" },
        { Authorization: "Bearer test-worker-secret" }
      )
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "Worker requests require userId or demoId",
    });
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    expect(prisma.videoJob.create).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
  });

  it("rejects worker requests when the supplied demo has no owner", async () => {
    vi.stubEnv("CALLBACK_SECRET", "test-worker-secret");
    vi.mocked(prisma.demo.findUnique).mockResolvedValue(null as never);

    const res = await POST(
      makePostRequest(
        {
          videoUrl: "https://example.com/v.mp4",
          demoId: "missing-demo",
        },
        { Authorization: "Bearer test-worker-secret" }
      )
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "A valid demo owner is required for worker requests",
    });
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    expect(prisma.videoJob.create).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
  });
});
