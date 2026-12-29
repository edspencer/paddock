/**
 * REST route coverage gaps (routes.ts), driven through the REAL app via
 * `app.inject` (no socket needed for these — they're pure reads/metadata ops).
 *
 * Covers the endpoints the chat/promote/git/crud suites don't already exercise:
 *   - rename + delete chat, incl. unknown-slug 404s
 *   - pins: pin/unpin and the path-traversal guard (escaping the project dir)
 *   - the /context endpoints, with and without usage data
 *   - GET /overview (curated + empty), GET /changelog, GET /files/:name + kinds
 *   - the GitHub device-flow endpoints (connect/poll/disconnect) with mocked fetch
 *   - /api/models shape + the /api/git/github status block
 *
 * A handful of these need a real transcript on disk; for those we run ONE chat
 * turn over WS (the only way to mint a real session id) and then drive the REST
 * endpoints against it.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { startTestApp, type TestApp } from "../helpers/app.js";
import { listen, connectWs, type WsClient, type WsEvent } from "../helpers/ws.js";
import { AttachmentStore } from "../../src/attachments.js";
import { PADDOCK_VERSION } from "../../src/version.js";
import { symbols as pinoSymbols } from "pino";

const isComplete = (slug: string) => (e: WsEvent) =>
  e.type === "chat:complete" &&
  e.payload?.projectSlug === slug &&
  typeof e.payload?.sessionId === "string";

/** Minimal Response stand-in for the mocked GitHub fetch. */
function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}): Response {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
  } as unknown as Response;
}

describe("integration: REST route coverage (real app, fake claude)", () => {
  let t: TestApp;
  let port: number;
  let ws: WsClient;

  beforeAll(async () => {
    t = await startTestApp();
    await t.app.inject({ method: "POST", url: "/api/projects", payload: { name: "Routes Proj" } });
    ({ port } = await listen(t.app));
    ws = await connectWs(port);
  });
  afterAll(async () => {
    ws?.close();
    await t.teardown();
  });

  /** Run one chat turn and return its session id (a real transcript on disk). */
  async function oneTurn(slug: string, message: string): Promise<string> {
    const mark = ws.mark();
    ws.send({ type: "chat:send", payload: { projectSlug: slug, sessionId: null, message } });
    const complete = await ws.waitFor(isComplete(slug), { from: mark });
    return complete.payload?.sessionId as string;
  }

  // --- /api/models edge cases -------------------------------------------------

  it("GET /api/models lists models with the keeper default", async () => {
    const body = (await t.app.inject({ method: "GET", url: "/api/models" })).json();
    expect(body.defaultModel).toBe("claude-opus-5-6");
    const ids = body.models.map((m: { id: string }) => m.id);
    expect(ids).toContain("claude-opus-5-5");
    expect(ids).toContain("claude-opus-5-6");
    expect(ids).toContain("claude-opus-5");
    expect(ids).not.toContain("claude-opus-4-8"); // dropped: three most recent Opus only
    expect(ids).toContain("claude-fable-5-2");
    expect(ids).toContain("claude-fable-5-1");
    expect(ids).toContain("claude-fable-5");
    expect(ids).toContain("claude-sonnet-5-6");
    expect(ids).toContain("claude-sonnet-5-5");
    expect(ids).toContain("claude-sonnet-5");
    expect(ids).toContain("claude-haiku-5-5");
    // Every model carries a positive context limit (drives the meter).
    for (const m of body.models) expect(m.contextLimit).toBeGreaterThan(0);
    // The box-wide keeper drive-mode default (issue #122): the Settings tab reads
    // it to show the effective inherited value. Defaults to session (#316).
    expect(["batch", "session"]).toContain(body.driveModeDefault);
    // The instance-wide max spawn depth default (issue #262). Defaults to 1.
    expect(body.maxSpawnDepthDefault).toBe(1);
    // The instance-wide keeper-chat recovery defaults (issue #301): Layer 2 ON,
    // Layer 3 OFF, guards at their documented values. The web resolves the
    // effective per-project value against this to gate the Continue affordance.
    expect(body.recoveryDefault).toEqual({
      surfaceKilledTask: true,
      autoReDrive: false,
      debounceMs: 5000,
      maxRetries: 1,
    });
    // With no PADDOCK_MODELS set, the full catalog is offered (unchanged behaviour):
    // every catalog id is present + the keeper default is the real default (#457).
    expect(ids).toContain("claude-haiku-4-5-20251001");
    expect(body.defaultModel).toBe("claude-opus-5-6");
  });

  // --- overview + changelog + files ------------------------------------------

  it("GET /overview returns '' before any sweep and the content after writeOverview", async () => {
    const empty = await t.app.inject({ method: "GET", url: "/api/projects/routes-proj/overview" });
    expect(empty.statusCode).toBe(200);
    expect(empty.headers["content-type"]).toContain("text/markdown");
    expect(empty.body).toBe("");

    await t.projects.writeOverview("routes-proj", "# Current State\nAll good.");
    const filled = await t.app.inject({ method: "GET", url: "/api/projects/routes-proj/overview" });
    expect(filled.body).toContain("# Current State");
  });

  it("GET /overview 404s for an unknown project", async () => {
    const res = await t.app.inject({ method: "GET", url: "/api/projects/ghost/overview" });
    expect(res.statusCode).toBe(404);
  });

  it("GET /changelog returns the seeded changelog (markdown), 404 for unknown", async () => {
    const ok = await t.app.inject({ method: "GET", url: "/api/projects/routes-proj/changelog" });
    expect(ok.headers["content-type"]).toContain("text/markdown");
    expect(ok.body).toContain("Project opened.");
    const bad = await t.app.inject({ method: "GET", url: "/api/projects/ghost/changelog" });
    expect(bad.statusCode).toBe(404);
  });

  it("GET /files/:name returns content + a render kind, and 404s a missing file", async () => {
    const project = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj" })
    ).json().project;
    await fs.writeFile(path.join(project.dir, "page.html"), "<h1>hi</h1>", "utf8");

    const file = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj/files/page.html" })
    ).json();
    expect(file.kind).toBe("html");
    expect(file.content).toContain("<h1>hi</h1>");

    const missing = await t.app.inject({
      method: "GET",
      url: "/api/projects/routes-proj/files/nope.md",
    });
    expect(missing.statusCode).toBe(404);
  });

  it("GET /files/:name for an image returns kind:image + empty content; ?raw=1 streams bytes (issue #61)", async () => {
    const project = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj" })
    ).json().project;
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    await fs.writeFile(path.join(project.dir, "pixel.png"), png);

    // JSON path: kind image, no mangled binary in content.
    const meta = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj/files/pixel.png" })
    ).json();
    expect(meta.kind).toBe("image");
    expect(meta.content).toBe("");

    // Raw path: real bytes + correct Content-Type + locked-down headers.
    const raw = await t.app.inject({
      method: "GET",
      url: "/api/projects/routes-proj/files/pixel.png?raw=1",
    });
    expect(raw.statusCode).toBe(200);
    expect(raw.headers["content-type"]).toBe("image/png");
    expect(raw.headers["content-security-policy"]).toContain("sandbox");
    expect(raw.headers["x-content-type-options"]).toBe("nosniff");
    expect(Buffer.compare(raw.rawPayload, png)).toBe(0);

    // Raw path 404s a missing file.
    const rawMissing = await t.app.inject({
      method: "GET",
      url: "/api/projects/routes-proj/files/nope.png?raw=1",
    });
    expect(rawMissing.statusCode).toBe(404);
  });

  it("GET /files/:name for a PDF returns kind:pdf + empty content; ?raw=1 streams it without the sandbox CSP (issue #917)", async () => {
    const project = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj" })
    ).json().project;
    // A minimal but structurally real PDF: a %PDF- header, a binary comment line
    // (the bytes that UTF-8 decoding destroys), and an %%EOF trailer.
    const pdf = Buffer.concat([
      Buffer.from("%PDF-1.4\n"),
      Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]),
      Buffer.from("1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"),
    ]);
    await fs.writeFile(path.join(project.dir, "report.pdf"), pdf);

    // JSON path: its own kind, and NO lossily-decoded binary in content.
    const meta = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj/files/report.pdf" })
    ).json();
    expect(meta.kind).toBe("pdf");
    expect(meta.content).toBe("");
    // The regression itself: the old code returned the bytes UTF-8 decoded, so
    // content carried U+FFFD replacement chars. Assert none can come back.
    expect(meta.content).not.toContain("�");

    // Raw path: byte-exact, correct type, and — critically — no `sandbox` token.
    // Under a bare `sandbox` CSP the browser's native PDF viewer renders nothing.
    const raw = await t.app.inject({
      method: "GET",
      url: "/api/projects/routes-proj/files/report.pdf?raw=1",
    });
    expect(raw.statusCode).toBe(200);
    expect(raw.headers["content-type"]).toBe("application/pdf");
    expect(raw.headers["content-security-policy"]).toBe("default-src 'none'");
    expect(raw.headers["content-security-policy"]).not.toContain("sandbox");
    expect(raw.headers["x-content-type-options"]).toBe("nosniff");
    expect(Buffer.compare(raw.rawPayload, pdf)).toBe(0);

    // Control: a sibling non-PDF on the SAME route keeps the locked-down CSP,
    // so this proves a targeted change rather than a blanket relaxation.
    await fs.writeFile(path.join(project.dir, "sibling.txt"), "hello");
    const txt = await t.app.inject({
      method: "GET",
      url: "/api/projects/routes-proj/files/sibling.txt?raw=1",
    });
    expect(txt.headers["content-security-policy"]).toContain("sandbox");
  });

  // --- chat attachments: byte-range serving (issue #126) ---------------------

  it("GET /api/chat-files/:id honors HTTP byte ranges (206) for inline video playback", async () => {
    // Seed an attachment directly in the store's flat dir (the endpoint serves by
    // id, so no chat/transcript is needed). A uuid-shaped id + .mp4 ext matches
    // the store's ID_RE and resolves the video/mp4 content-type.
    const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.mp4";
    const body = Buffer.from("VIDEODATA0123456789"); // 19 bytes of stand-in payload
    const attachDir = path.join(t.cfg.dataDir, "attachments");
    await fs.mkdir(attachDir, { recursive: true });
    await fs.writeFile(path.join(attachDir, id), body);

    // No Range → 200, full body, and range support advertised.
    const full = await t.app.inject({ method: "GET", url: `/api/chat-files/${id}` });
    expect(full.statusCode).toBe(200);
    expect(full.headers["content-type"]).toBe("video/mp4");
    expect(full.headers["accept-ranges"]).toBe("bytes");
    // Video/PDF drop the `sandbox` token so nothing interferes with playback.
    expect(full.headers["content-security-policy"]).toBe("default-src 'none'");
    expect(Buffer.compare(full.rawPayload, body)).toBe(0);

    // Range: bytes=0-3 → 206 with the first 4 bytes + a matching Content-Range.
    const part = await t.app.inject({
      method: "GET",
      url: `/api/chat-files/${id}`,
      headers: { range: "bytes=0-3" },
    });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 0-3/${body.length}`);
    expect(part.headers["content-length"]).toBe("4");
    expect(part.headers["accept-ranges"]).toBe("bytes");
    expect(Buffer.compare(part.rawPayload, body.subarray(0, 4))).toBe(0);

    // A suffix range (last 5 bytes) also resolves to 206.
    const suffix = await t.app.inject({
      method: "GET",
      url: `/api/chat-files/${id}`,
      headers: { range: "bytes=-5" },
    });
    expect(suffix.statusCode).toBe(206);
    expect(suffix.headers["content-range"]).toBe(`bytes ${body.length - 5}-${body.length - 1}/${body.length}`);
    expect(Buffer.compare(suffix.rawPayload, body.subarray(body.length - 5))).toBe(0);

    // An out-of-bounds range → 416 with the resource's total size.
    const bad = await t.app.inject({
      method: "GET",
      url: `/api/chat-files/${id}`,
      headers: { range: `bytes=${body.length}-` },
    });
    expect(bad.statusCode).toBe(416);
    expect(bad.headers["content-range"]).toBe(`bytes */${body.length}`);

    // Unknown id still 404s.
    const missing = await t.app.inject({
      method: "GET",
      url: "/api/chat-files/00000000-0000-0000-0000-000000000000.mp4",
    });
    expect(missing.statusCode).toBe(404);
  });

  it("GET /files (listing) 404s for an unknown project", async () => {
    const res = await t.app.inject({ method: "GET", url: "/api/projects/ghost/files" });
    expect(res.statusCode).toBe(404);
  });

  it("GET /files lists entries with kinds (dirs first) and descends via ?path (#259)", async () => {
    const project = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj" })
    ).json().project;
    await fs.mkdir(path.join(project.dir, "design"), { recursive: true });
    await fs.writeFile(path.join(project.dir, "design", "plan.md"), "# plan", "utf8");
    await fs.writeFile(path.join(project.dir, "top.md"), "top", "utf8");

    // Root listing: entries carry a kind, directories sort ahead of files.
    const root = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj/files" })
    ).json();
    expect(root.path).toBe("");
    expect(root.kind).toBe("dir");
    const design = root.entries.find((e: { name: string }) => e.name === "design");
    expect(design.kind).toBe("dir");
    expect(root.entries.find((e: { name: string }) => e.name === "top.md").kind).toBe("file");
    const firstFileIdx = root.entries.findIndex((e: { kind: string }) => e.kind === "file");
    const lastDirIdx = root.entries.map((e: { kind: string }) => e.kind).lastIndexOf("dir");
    expect(lastDirIdx).toBeLessThan(firstFileIdx);

    // Descending into the subdirectory returns its one level.
    const sub = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj/files?path=design" })
    ).json();
    expect(sub.path).toBe("design");
    expect(sub.kind).toBe("dir");
    expect(sub.entries).toEqual([{ name: "plan.md", kind: "file" }]);

    // A ?path that names a FILE resolves to kind:"file" (200) so the client
    // drops into the viewer without a noisy error (#259).
    const asFile = await t.app.inject({
      method: "GET",
      url: "/api/projects/routes-proj/files?path=design%2Fplan.md",
    });
    expect(asFile.statusCode).toBe(200);
    expect(asFile.json().kind).toBe("file");
    expect(asFile.json().entries).toEqual([]);

    // A ?path that escapes the project dir is rejected (traversal guard).
    const escape = await t.app.inject({
      method: "GET",
      url: "/api/projects/routes-proj/files?path=..%2F..",
    });
    expect(escape.statusCode).toBe(400);

    // The single-file endpoint reads a NESTED name (design/plan.md) — the
    // traversal-guarded read path already supports subdirectories (#259).
    const nested = (
      await t.app.inject({
        method: "GET",
        url: "/api/projects/routes-proj/files/design%2Fplan.md",
      })
    ).json();
    expect(nested.kind).toBe("markdown");
    expect(nested.content).toContain("# plan");
  });

  it("GET /api/chat-files/:id serves a .pdf as application/pdf WITHOUT the sandbox CSP (issue #128)", async () => {
    // Drop a PDF straight into the attachment store the app reads from.
    const store = new AttachmentStore(path.join(t.cfg.dataDir, "attachments"));
    await store.init();
    const id = await store.save(Buffer.from("%PDF-1.4\n%%EOF"), "report.pdf");

    const res = await t.app.inject({ method: "GET", url: `/api/chat-files/${id}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    // The native PDF viewer can't paint under a bare `sandbox` CSP.
    expect(res.headers["content-security-policy"]).toBe("default-src 'none'");
    expect(res.headers["content-security-policy"]).not.toContain("sandbox");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");

    // A non-PDF attachment keeps the original locked-down sandbox CSP.
    const txtId = await store.save(Buffer.from("hello"), "note.txt");
    const txt = await t.app.inject({ method: "GET", url: `/api/chat-files/${txtId}` });
    expect(txt.headers["content-security-policy"]).toContain("sandbox");
  });

  // --- pins: pin/unpin + traversal guard -------------------------------------

  it("PUT /pins rejects a missing file and a traversal attempt; unpin is idempotent", async () => {
    // Missing file → 400 invalid.
    const missing = await t.app.inject({
      method: "PUT",
      url: "/api/projects/routes-proj/pins",
      payload: { file: "does-not-exist.md" },
    });
    expect(missing.statusCode).toBe(400);

    // Path traversal → guarded (400), never escapes the project dir.
    const traversal = await t.app.inject({
      method: "PUT",
      url: "/api/projects/routes-proj/pins",
      payload: { file: "../../etc/passwd" },
    });
    expect(traversal.statusCode).toBe(400);

    // Empty file name → 400.
    const empty = await t.app.inject({
      method: "PUT",
      url: "/api/projects/routes-proj/pins",
      payload: { file: "" },
    });
    expect(empty.statusCode).toBe(400);

    // Unpin a file that was never pinned → 200, no-op (still []).
    const unpin = await t.app.inject({
      method: "DELETE",
      url: "/api/projects/routes-proj/pins/never-pinned.md",
    });
    expect(unpin.statusCode).toBe(200);
    expect(unpin.json().project.pinned).toEqual([]);
  });

  it("pin then unpin a real file round-trips through project.yaml", async () => {
    const project = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj" })
    ).json().project;
    await fs.writeFile(path.join(project.dir, "pinme.md"), "# pin", "utf8");

    const pinned = (
      await t.app.inject({
        method: "PUT",
        url: "/api/projects/routes-proj/pins",
        payload: { file: "pinme.md" },
      })
    ).json().project.pinned;
    expect(pinned).toContain("pinme.md");

    // Pinning again dedupes (still one entry).
    const again = (
      await t.app.inject({
        method: "PUT",
        url: "/api/projects/routes-proj/pins",
        payload: { file: "pinme.md" },
      })
    ).json().project.pinned;
    expect(again).toEqual(["pinme.md"]);

    const after = (
      await t.app.inject({
        method: "DELETE",
        url: "/api/projects/routes-proj/pins/pinme.md",
      })
    ).json().project.pinned;
    expect(after).not.toContain("pinme.md");
  });

  // --- context endpoints ------------------------------------------------------

  it("GET project /context returns usage after a turn and null for an unknown session", async () => {
    const sessionId = await oneTurn("routes-proj", "hello for context");
    const ctx = (
      await t.app.inject({
        method: "GET",
        url: `/api/projects/routes-proj/chats/${sessionId}/context`,
      })
    ).json();
    expect(ctx.usage).toBeTruthy();
    expect(ctx.usage.contextTokens).toBeGreaterThan(0);
    // Default keeper model is Opus 5 → 1M context window.
    expect(ctx.usage.contextLimit).toBe(1_000_000);

    const none = (
      await t.app.inject({
        method: "GET",
        url: `/api/projects/routes-proj/chats/00000000-0000-0000-0000-000000000000/context`,
      })
    ).json();
    expect(none.usage).toBeNull();
  });

  it("GET project /context 404s for an unknown project slug", async () => {
    const res = await t.app.inject({
      method: "GET",
      url: "/api/projects/ghost/chats/whatever/context",
    });
    expect(res.statusCode).toBe(404);
  });

  // --- chat-list usage ring (issue #77) --------------------------------------

  it("per-chat context usage comes from the bulk usage endpoint, not the list (issue #116)", async () => {
    const sessionId = await oneTurn("routes-proj", "hello for list usage");

    // The chat list and project detail are now usage-FREE: the per-session
    // transcript parse that fills the rings is deliberately kept off these hot
    // paths so the ProjectView renders immediately (issue #116).
    const chats = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj/chats" })
    ).json().chats as Array<{
      sessionId: string;
      contextTokens?: number;
      contextLimit?: number;
    }>;
    const entry = chats.find((c) => c.sessionId === sessionId);
    expect(entry).toBeTruthy();
    expect(entry).not.toHaveProperty("contextTokens");
    expect(entry).not.toHaveProperty("contextLimit");

    const detail = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj" })
    ).json();
    const detailEntry = (detail.chats as typeof chats).find((c) => c.sessionId === sessionId);
    expect(detailEntry).not.toHaveProperty("contextTokens");

    // The rings are fed by the dedicated bulk endpoint, keyed by session id.
    const usage = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj/chats/usage" })
    ).json().usage as Record<string, { contextTokens: number; contextLimit: number }>;
    expect(usage[sessionId]).toBeTruthy();
    expect(usage[sessionId].contextTokens).toBeGreaterThan(0);
    // Default keeper model is Opus 5 → 1M context window.
    expect(usage[sessionId].contextLimit).toBe(1_000_000);
  });

  // --- rename + delete chat (project) ----------------------------------------

  it("PATCH a project chat sets then clears its custom name", async () => {
    const sessionId = await oneTurn("routes-proj", "name me");

    const rename = await t.app.inject({
      method: "PATCH",
      url: `/api/projects/routes-proj/chats/${sessionId}`,
      payload: { name: "My Renamed Chat" },
    });
    expect(rename.statusCode).toBe(200);
    expect(rename.json().ok).toBe(true);

    t.herdctl.invalidateSessions("keeper-routes-proj");
    const chats = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj/chats" })
    ).json().chats;
    const renamed = chats.find((c: { sessionId: string }) => c.sessionId === sessionId);
    expect(renamed?.name).toBe("My Renamed Chat");

    // Clearing the name (null) succeeds.
    const clear = await t.app.inject({
      method: "PATCH",
      url: `/api/projects/routes-proj/chats/${sessionId}`,
      payload: { name: null },
    });
    expect(clear.statusCode).toBe(200);
  });

  it("PATCH a project chat 404s for an unknown project slug", async () => {
    const res = await t.app.inject({
      method: "PATCH",
      url: "/api/projects/ghost/chats/abc",
      payload: { name: "x" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("DELETE a project chat removes its transcript (removed:true), false when absent", async () => {
    const sessionId = await oneTurn("routes-proj", "delete me");

    const del = await t.app.inject({
      method: "DELETE",
      url: `/api/projects/routes-proj/chats/${sessionId}`,
    });
    expect(del.statusCode).toBe(200);
    expect(del.json().removed).toBe(true);

    // Gone from the listing.
    t.herdctl.invalidateSessions("keeper-routes-proj");
    const chats = (
      await t.app.inject({ method: "GET", url: "/api/projects/routes-proj/chats" })
    ).json().chats;
    expect(chats.map((c: { sessionId: string }) => c.sessionId)).not.toContain(sessionId);

    // Deleting again → removed:false.
    const again = await t.app.inject({
      method: "DELETE",
      url: `/api/projects/routes-proj/chats/${sessionId}`,
    });
    expect(again.json().removed).toBe(false);
  });

  it("DELETE a project chat 404s for an unknown project slug", async () => {
    const res = await t.app.inject({ method: "DELETE", url: "/api/projects/ghost/chats/abc" });
    expect(res.statusCode).toBe(404);
  });

  // --- messages listings ------------------------------------------------------

  it("GET project chat messages 404s for an unknown project slug", async () => {
    const res = await t.app.inject({
      method: "GET",
      url: "/api/projects/ghost/chats/abc/messages",
    });
    expect(res.statusCode).toBe(404);
  });

  // --- thin / convenience endpoints ------------------------------------------

  it("GET /api/fleet reports status + agents", async () => {
    const body = (await t.app.inject({ method: "GET", url: "/api/fleet" })).json();
    expect(body.status).toBeTruthy();
    const names = (body.agents as Array<{ name: string }>).map((a) => a.name);
    expect(names).toContain("keeper-routes-proj");
  });

  /**
   * Found by the conformance runner, not by hand (SPEC §3).
   *
   * `serve`'s first stdout line has to be `Paddock <version>: <url>` — that is
   * the line a script reads to find the URL. Boot logging happens before the
   * server can know it has bound, so with pino on stdout a machine with no
   * Claude login (every CI runner, every fresh install) printed
   * `{"level":40,…,"msg":"no Claude credentials found…"}` as the first line
   * instead. Asserted on the stream pino actually holds, because the failure is
   * silent: everything still works, the line is just in the wrong place.
   */
  it("logs to stderr, so stdout's first line can be serve's banner (SPEC §3)", () => {
    expect((t.app.log as unknown as Record<symbol, unknown>)[pinoSymbols.streamSym]).toBe(
      process.stderr,
    );
  });

  it("GET /api/health is ok, and carries the running version (SPEC §8)", async () => {
    const res = await t.app.inject({ method: "GET", url: "/api/health" });
    expect(res.json().ok).toBe(true);
    // The CLI contract's one required server field. `paddock service status`
    // compares it with the version the unit points at, and wave C2's `update`
    // uses it to confirm the service came back as the version it just
    // installed rather than merely coming back.
    expect(res.json().version).toBe(PADDOCK_VERSION);
  });

  it("POST /api/projects/:slug/chats returns the WS target metadata (201)", async () => {
    const res = await t.app.inject({ method: "POST", url: "/api/projects/routes-proj/chats" });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.projectSlug).toBe("routes-proj");
    expect(body.sessionId).toBeNull();
    expect(body.ws).toBe("/ws");
  });

  it("POST /api/projects/:slug/chats 404s for an unknown project", async () => {
    const res = await t.app.inject({ method: "POST", url: "/api/projects/ghost/chats" });
    expect(res.statusCode).toBe(404);
  });

  it("GET /api/projects/:slug/chats 404s for an unknown project", async () => {
    const res = await t.app.inject({ method: "GET", url: "/api/projects/ghost/chats" });
    expect(res.statusCode).toBe(404);
  });

  it("POST /api/git/push returns pushed:false when the store is not a repo", async () => {
    const res = await t.app.inject({ method: "POST", url: "/api/git/push" });
    expect(res.statusCode).toBe(200);
    expect(res.json().pushed).toBe(false);
  });

  it("git/status, git/diff and git/commit 404 for an unknown project slug", async () => {
    expect(
      (await t.app.inject({ method: "GET", url: "/api/projects/ghost/git/status" })).statusCode,
    ).toBe(404);
    expect(
      (await t.app.inject({ method: "GET", url: "/api/projects/ghost/git/diff" })).statusCode,
    ).toBe(404);
    expect(
      (
        await t.app.inject({
          method: "POST",
          url: "/api/projects/ghost/git/commit",
          payload: { message: "x" },
        })
      ).statusCode,
    ).toBe(404);
  });

  it("GET /api/projects/:slug/git/diff returns '' (200 text) when not a repo", async () => {
    const res = await t.app.inject({ method: "GET", url: "/api/projects/routes-proj/git/diff" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.body).toBe("");
  });

  it("PATCH a project with no body succeeds (no-op update)", async () => {
    const res = await t.app.inject({ method: "PATCH", url: "/api/projects/routes-proj" });
    expect(res.statusCode).toBe(200);
    expect(res.json().project.slug).toBe("routes-proj");
  });

  it("POST /api/projects with no body 400s (name required)", async () => {
    const res = await t.app.inject({ method: "POST", url: "/api/projects" });
    expect(res.statusCode).toBe(400);
  });

  // --- GitHub device-flow endpoints (mocked fetch) ---------------------------

  describe("GitHub device-flow endpoints", () => {
    // The client id is folded into PaddockConfig (issue #269), resolved once at
    // build. So the "configured" cases run against a dedicated app built WITH a
    // client id, and the "not configured" case uses the outer `t` app (built
    // without one) — no runtime env toggling.
    const realFetch = globalThis.fetch;
    let fetchMock: ReturnType<typeof vi.fn>;
    let gh: TestApp;

    beforeAll(async () => {
      gh = await startTestApp({ githubClientId: "Iv1.routes" });
      fetchMock = vi.fn();
      globalThis.fetch = fetchMock as unknown as typeof fetch;
    });
    afterAll(async () => {
      globalThis.fetch = realFetch;
      await gh.teardown();
    });

    it("POST /connect 400s when no client id is configured", async () => {
      const res = await t.app.inject({ method: "POST", url: "/api/git/github/connect" });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/not configured/i);
    });

    it("POST /connect returns the device code when configured", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          device_code: "DC-1",
          user_code: "AAAA-BBBB",
          verification_uri: "https://github.com/login/device",
          interval: 5,
          expires_in: 900,
        }),
      );
      const res = await gh.app.inject({ method: "POST", url: "/api/git/github/connect" });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.userCode).toBe("AAAA-BBBB");
      expect(body.deviceCode).toBe("DC-1");
    });

    it("POST /poll requires a deviceCode (400 when missing)", async () => {
      const res = await t.app.inject({
        method: "POST",
        url: "/api/git/github/poll",
        payload: {},
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/deviceCode required/i);
    });

    it("POST /poll surfaces pending", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: "authorization_pending" }));
      const res = await gh.app.inject({
        method: "POST",
        url: "/api/git/github/poll",
        payload: { deviceCode: "DC-1" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe("pending");
    });

    it("POST /poll authorizes, /api/git reports connected, /disconnect clears it", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ access_token: "gho_routes", scope: "repo" }))
        .mockResolvedValueOnce(jsonResponse({ login: "octocat" }));
      const poll = await gh.app.inject({
        method: "POST",
        url: "/api/git/github/poll",
        payload: { deviceCode: "DC-1" },
      });
      expect(poll.json().status).toBe("authorized");

      // The token file lives under the data dir at 0600.
      const tokenFile = path.join(gh.cfg.dataDir, "github-auth.json");
      const st = await fs.stat(tokenFile);
      expect(st.mode & 0o777).toBe(0o600);

      // /api/git reflects the connection.
      const git = (await gh.app.inject({ method: "GET", url: "/api/git" })).json();
      expect(git.github.connected).toBe(true);
      expect(git.github.login).toBe("octocat");

      // Disconnect clears it.
      const disc = await gh.app.inject({ method: "POST", url: "/api/git/github/disconnect" });
      expect(disc.statusCode).toBe(200);
      expect(disc.json().ok).toBe(true);
      const after = (await gh.app.inject({ method: "GET", url: "/api/git" })).json();
      expect(after.github.connected).toBe(false);
    });
  });
});
