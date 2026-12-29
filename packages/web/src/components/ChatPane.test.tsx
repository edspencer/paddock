import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChatPane, STOP_TIMEOUT_MESSAGE, STOP_TIMEOUT_MS } from "./ChatPane";
import type { ChatHandlers } from "../lib/ws";
import type { HistoryMessage } from "../lib/types";
import { makeModelsResponse, historyResult } from "../test/factories";
import { SUBAGENT_POLL_MS } from "./chat/useSubagentActivity";
import { attachmentRefsKey } from "../lib/attachmentRefs";

// --- a thin fake chat socket --------------------------------------------------
// We capture the handlers ChatPane subscribes with so a test can drive streamed
// events (onResponse/onComplete/onError) and assert the rendered transcript. The
// fake records sends/cancels for assertion.
interface FakeSub {
  projectSlug: string;
  sessionId: string | null;
  handlers: ChatHandlers;
  setSessionId: (id: string | null) => void;
}
let subs: FakeSub[] = [];
const sends: Array<{ slug: string; message: string; sessionId: string | null; opts?: unknown }> = [];
const commands: Array<{ slug: string; message: string; sessionId: string | null }> = [];
const cancels: string[] = [];
const queuedSets: Array<{
  slug: string;
  sessionId: string;
  text: string | null;
  qid?: string | null;
}> = [];
const continues: Array<{ slug: string; sessionId: string }> = [];
let stateCb: ((s: string) => void) | null = null;
/*
 * #848 stop-task control surface for the mock. Held at module scope so a test
 * can push background work into the bar and then choose whether the server ever
 * answers — which is the only way to exercise a LOST reply.
 */
let bgCb: ((tasks: unknown[]) => void) | null = null;
let stopResultCb: ((r: { taskId: string; outcome: string; message?: string }) => void) | null =
  null;
const stopTaskCalls: Array<{ sessionId: string; taskId: string }> = [];

vi.mock("../lib/ws", () => ({
  chatClient: {
    state: "open",
    // #604: the pane subscribes to live background work. Most suites are about
    // other things, so the mock starts idle; the #848 suite pushes tasks in
    // through `bgCb`.
    onBackgroundWork: (_sessionId: string, cb: (tasks: unknown[]) => void) => {
      bgCb = cb;
      cb([]);
      return () => {
        bgCb = null;
      };
    },
    // #848: the pane also subscribes to the outcome of its own stop requests.
    // Captured rather than stubbed away, so a test can answer — or deliberately
    // NOT answer, which is the only way to reproduce a lost reply.
    onStopTaskResult: (
      _sessionId: string,
      cb: (r: { taskId: string; outcome: string; message?: string }) => void,
    ) => {
      stopResultCb = cb;
      return () => {
        stopResultCb = null;
      };
    },
    stopTask: (sessionId: string, taskId: string) => {
      stopTaskCalls.push({ sessionId, taskId });
    },
    // #848: the pane also subscribes to the outcome of its own stop requests.
    // Nothing running in these suites, so this never fires.
    onState: (cb: (s: string) => void) => {
      stateCb = cb;
      cb("open");
      return () => {
        stateCb = null;
      };
    },
    subscribe: (projectSlug: string, sessionId: string | null, handlers: ChatHandlers) => {
      const sub: FakeSub = {
        projectSlug,
        sessionId,
        handlers,
        setSessionId(id) {
          this.sessionId = id;
        },
      };
      subs.push(sub);
      return { setSessionId: (id: string | null) => sub.setSessionId(id), unsubscribe: () => {} };
    },
    send: (slug: string, message: string, sessionId: string | null, opts?: unknown) =>
      sends.push({ slug, message, sessionId, opts }),
    sendCommand: (slug: string, message: string, sessionId: string | null) =>
      commands.push({ slug, message, sessionId }),
    cancel: (jobId: string) => cancels.push(jobId),
    setQueued: (slug: string, sessionId: string, text: string | null, qid?: string | null) =>
      queuedSets.push({ slug, sessionId, text, qid }),
    continueChat: (slug: string, sessionId: string) => continues.push({ slug, sessionId }),
  },
}));

const getModels = vi.fn();
const chatContext = vi.fn();
const subagentMessages = vi.fn();
const projectCommands = vi.fn();
// The composer's DictationButton probes transcriptionStatus on mount; default to
// "dictation off" so it renders nothing and most tests see the same composer they
// always have. The dictation-queue test (#365) overrides these two per-test.
const transcriptionStatus = vi.fn();
const transcribe = vi.fn();
vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return {
    ...actual,
    api: {
      getModels: (...a: unknown[]) => getModels(...a),
      chatContext: (...a: unknown[]) => chatContext(...a),
      subagentMessages: (...a: unknown[]) => subagentMessages(...a),
      // Slash-command autocomplete source (issue #103).
      projectCommands: (...a: unknown[]) => projectCommands(...a),
      transcriptionStatus: (...a: unknown[]) => transcriptionStatus(...a),
      transcribe: (...a: unknown[]) => transcribe(...a),
      // A sent real file's byte URL (#944's image cases).
      chatFileRawUrl: (id: string) => `/api/chat-files/${id}`,
    },
  };
});

const COMMANDS = [
  { name: "compact", description: "Clear conversation history but keep a summary", argumentHint: "" },
  { name: "clear", description: "Clear conversation history", argumentHint: "" },
  { name: "review", description: "Review a pull request", argumentHint: "<pr>" },
];

const MODELS = makeModelsResponse({
  models: [
    { id: "claude-opus-4-8", label: "Opus 4.8", contextLimit: 1_000_000 },
    { id: "claude-sonnet-4", label: "Sonnet 4", contextLimit: 200_000 },
  ],
  defaultModel: "claude-opus-4-8",
});

const sub = () => subs[subs.length - 1];

beforeEach(() => {
  subs = [];
  sends.length = 0;
  stopTaskCalls.length = 0;
  commands.length = 0;
  cancels.length = 0;
  queuedSets.length = 0;
  continues.length = 0;
  stateCb = null;
  getModels.mockReset().mockResolvedValue(MODELS);
  chatContext.mockReset().mockResolvedValue(null);
  subagentMessages.mockReset().mockResolvedValue([]);
  projectCommands.mockReset().mockResolvedValue(COMMANDS);
  transcriptionStatus
    .mockReset()
    .mockResolvedValue({ available: false, mode: "off" as const, model: "" });
  transcribe.mockReset().mockResolvedValue("");
  localStorage.clear();
});

describe("ChatPane: empty + send", () => {
  it("shows the empty hint and disables Send until there's a draft", async () => {
    render(<ChatPane projectSlug="proj" emptyHint="nothing here yet" />);
    expect(await screen.findByText("nothing here yet")).toBeInTheDocument();
    const send = screen.getByRole("button", { name: /^Send$/ });
    expect(send).toBeDisabled();
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "hi");
    expect(send).toBeEnabled();
  });

  it("sends the draft, renders the user bubble, and streams the assistant reply", async () => {
    render(<ChatPane projectSlug="proj" projectModel="claude-opus-4-8" />);
    await screen.findByRole("button", { name: /^Send$/ });

    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "ping");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));

    // The user bubble shows; the composer cleared; a send went out.
    expect(screen.getByText("ping")).toBeInTheDocument();
    expect(sends).toHaveLength(1);
    expect(sends[0].message).toBe("ping");

    // While streaming the Send button flips to Stop.
    expect(screen.getByRole("button", { name: /Stop/ })).toBeInTheDocument();

    // Drive a streamed response + completion through the captured handlers.
    act(() => {
      sub().handlers.onResponse?.("Acknowledged: ", { sessionId: "sess-1", jobId: "job-1" });
      sub().handlers.onResponse?.("ping", { sessionId: "sess-1", jobId: "job-1" });
    });
    expect(screen.getByText("Acknowledged: ping")).toBeInTheDocument();

    act(() => {
      sub().handlers.onComplete?.({ sessionId: "sess-1", jobId: "job-1", success: true });
    });
    // Streaming ended → Send is back.
    await waitFor(() => expect(screen.getByRole("button", { name: /^Send$/ })).toBeInTheDocument());
  });

  it("Enter sends, Shift+Enter does not", async () => {
    render(<ChatPane projectSlug="proj" />);
    const box = screen.getByPlaceholderText(/Message Claude/i);
    await userEvent.type(box, "line one");
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(sends).toHaveLength(0);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(sends).toHaveLength(1);
    expect(sends[0].message).toBe("line one");
  });

  it("calls onSessionEstablished when a brand-new chat first gets a session id", async () => {
    const onEstablished = vi.fn();
    render(<ChatPane projectSlug="proj" onSessionEstablished={onEstablished} />);
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "go");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() => {
      sub().handlers.onComplete?.({ sessionId: "new-sess", jobId: "j", success: true });
    });
    await waitFor(() => expect(onEstablished).toHaveBeenCalledWith("new-sess"));
  });

  it("calls onTurnComplete after every completed turn (pull model)", async () => {
    const onTurnComplete = vi.fn();
    render(<ChatPane projectSlug="proj" onTurnComplete={onTurnComplete} />);
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "go");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() => sub().handlers.onComplete?.({ sessionId: "s", jobId: "j", success: true }));
    await waitFor(() => expect(onTurnComplete).toHaveBeenCalled());
  });
});

describe("ChatPane: composer auto-focus (#159)", () => {
  const composer = () => screen.getByPlaceholderText(/Message Claude/i);

  afterEach(() => vi.unstubAllGlobals());

  it("focuses the composer on mount for a session-less (New Chat) pane", async () => {
    render(<ChatPane projectSlug="proj" />);
    await waitFor(() => expect(composer()).toHaveFocus());
  });

  it("focuses the composer on mount when autoFocus is set (fork)", async () => {
    render(<ChatPane projectSlug="proj" autoFocus />);
    await waitFor(() => expect(composer()).toHaveFocus());
  });

  const stubDesktop = (desktop: boolean) =>
    vi.stubGlobal(
      "matchMedia",
      (q: string) =>
        ({
          matches: desktop && q === "(hover: hover) and (pointer: fine)",
          media: q,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );

  it("focuses the composer when opening an existing chat on a desktop", async () => {
    stubDesktop(true);
    const loadHistory = vi.fn().mockResolvedValue(historyResult([]));
    render(
      <ChatPane projectSlug="proj" initialSessionId="sess-1" loadHistory={loadHistory} />,
    );
    await waitFor(() => expect(composer()).toHaveFocus());
  });

  const renderExisting = () => {
    const loadHistory = vi.fn().mockResolvedValue(historyResult([]));
    return render(
      <ChatPane projectSlug="proj" initialSessionId="sess-1" loadHistory={loadHistory} />,
    );
  };

  it("leaves focus alone when another element already holds it", async () => {
    stubDesktop(true);
    const other = document.createElement("button");
    document.body.appendChild(other);
    other.focus();
    try {
      renderExisting();
      await waitFor(() => expect(projectCommands).toHaveBeenCalled());
      expect(other).toHaveFocus();
      expect(composer()).not.toHaveFocus();
    } finally {
      other.remove();
    }
  });

  it("takes focus from the sidebar chat row that triggered the switch", async () => {
    stubDesktop(true);
    const row = document.createElement("div");
    row.className = "chat-row";
    const link = document.createElement("button");
    row.appendChild(link);
    document.body.appendChild(row);
    link.focus();
    try {
      renderExisting();
      await waitFor(() => expect(composer()).toHaveFocus());
    } finally {
      row.remove();
    }
  });

  it("does NOT focus the composer when opening an existing chat on a touch device", async () => {
    stubDesktop(false);
    const loadHistory = vi.fn().mockResolvedValue(historyResult([]));
    render(
      <ChatPane projectSlug="proj" initialSessionId="sess-1" loadHistory={loadHistory} />,
    );
    await waitFor(() => expect(loadHistory).toHaveBeenCalledWith("sess-1"));
    expect(composer()).not.toHaveFocus();
  });
});

describe("ChatPane: slash-command autocomplete (#103)", () => {
  const composer = () => screen.getByPlaceholderText(/Message Claude/i);
  const menu = () => screen.queryByRole("menu", { name: /slash commands/i });

  it("fetches the project's commands for every chat", async () => {
    render(<ChatPane projectSlug="proj" />);
    await waitFor(() => expect(projectCommands).toHaveBeenCalledWith("proj"));
  });

  it("opens the menu on a leading slash and filters as the query narrows", async () => {
    render(<ChatPane projectSlug="proj" />);
    await waitFor(() => expect(projectCommands).toHaveBeenCalled());
    expect(menu()).toBeNull();

    await userEvent.type(composer(), "/");
    await waitFor(() => expect(menu()).toBeInTheDocument());
    // All three commands are offered for a bare slash.
    expect(screen.getByRole("menuitem", { name: /\/compact/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /\/review/ })).toBeInTheDocument();

    // Narrowing to "/cl" leaves only /clear (substring match on the name).
    await userEvent.type(composer(), "cl");
    await waitFor(() => {
      expect(screen.getByRole("menuitem", { name: /\/clear/ })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: /\/review/ })).toBeNull();
    });
  });

  it("does not open for a slash mid-text or once an argument is typed", async () => {
    render(<ChatPane projectSlug="proj" />);
    await waitFor(() => expect(projectCommands).toHaveBeenCalled());

    // Slash not at the start → no menu.
    await userEvent.type(composer(), "hello /compact");
    expect(menu()).toBeNull();

    await userEvent.clear(composer());
    // A trailing space (moved on to arguments) closes the menu.
    await userEvent.type(composer(), "/compact ");
    expect(menu()).toBeNull();
  });

  it("Enter accepts the highlighted command instead of sending", async () => {
    render(<ChatPane projectSlug="proj" />);
    await waitFor(() => expect(projectCommands).toHaveBeenCalled());

    await userEvent.type(composer(), "/");
    await waitFor(() => expect(menu()).toBeInTheDocument());
    // ArrowDown moves off the first row (/compact) to /clear, then Enter accepts.
    fireEvent.keyDown(composer(), { key: "ArrowDown" });
    fireEvent.keyDown(composer(), { key: "Enter" });

    // Nothing was sent; the composer holds "/clear " (trailing space) and the
    // menu closed because the query now contains whitespace.
    expect(sends).toHaveLength(0);
    expect(commands).toHaveLength(0);
    expect(composer()).toHaveValue("/clear ");
    await waitFor(() => expect(menu()).toBeNull());
  });

  it("Escape dismisses the menu without clearing the draft; Enter then sends the command", async () => {
    render(<ChatPane projectSlug="proj" />);
    await waitFor(() => expect(projectCommands).toHaveBeenCalled());

    await userEvent.type(composer(), "/compact");
    await waitFor(() => expect(menu()).toBeInTheDocument());
    fireEvent.keyDown(composer(), { key: "Escape" });
    await waitFor(() => expect(menu()).toBeNull());
    expect(composer()).toHaveValue("/compact");

    // With the menu dismissed, Enter falls through to send — a leading-slash
    // message routes to the command path (chatClient.sendCommand), not send.
    fireEvent.keyDown(composer(), { key: "Enter" });
    expect(sends).toHaveLength(0);
    expect(commands).toHaveLength(1);
    expect(commands[0].message).toBe("/compact");
  });

  it("clicking a row accepts it", async () => {
    render(<ChatPane projectSlug="proj" />);
    await waitFor(() => expect(projectCommands).toHaveBeenCalled());

    await userEvent.type(composer(), "/rev");
    const row = await screen.findByRole("menuitem", { name: /\/review/ });
    // onMouseDown drives selection (it preventDefaults to keep focus).
    fireEvent.mouseDown(row);
    expect(composer()).toHaveValue("/review ");
    expect(sends).toHaveLength(0);
  });
});

describe("ChatPane: cancel + errors", () => {
  it("Stop cancels the in-flight job by id", async () => {
    render(<ChatPane projectSlug="proj" />);
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "go");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    // The job id arrives on the first streamed event.
    act(() => sub().handlers.onResponse?.("…", { sessionId: "s", jobId: "job-42" }));
    fireEvent.click(screen.getByRole("button", { name: /Stop/ }));
    expect(cancels).toEqual(["job-42"]);
  });

  it("Stop in the pre-arm window defers the cancel, then fires it when the jobId arrives (#196)", async () => {
    render(<ChatPane projectSlug="proj" />);
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "go");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    // Pre-arm window: the turn is streaming (Stop shows) but no frame has carried
    // a jobId yet. Clicking Stop must NOT silently no-op...
    fireEvent.click(screen.getByRole("button", { name: /Stop/ }));
    expect(cancels).toEqual([]);
    // ...it defers, and fires the instant the jobId lands (here via chat:active).
    act(() => sub().handlers.onActive?.({ running: true, turnRunning: true, jobId: "job-late" }));
    expect(cancels).toEqual(["job-late"]);
  });

  it("Stop in a 2nd turn's pre-arm window cancels the new job, not the previous turn's stale id (#196)", async () => {
    render(<ChatPane projectSlug="proj" />);
    await screen.findByRole("button", { name: /^Send$/ });
    // Turn 1: send, arm job-1, complete.
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "one");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() => sub().handlers.onResponse?.("…", { sessionId: "s", jobId: "job-1" }));
    act(() => sub().handlers.onComplete?.({ sessionId: "s", jobId: "job-1", success: true }));
    await screen.findByRole("button", { name: /^Send$/ });
    // Turn 2: send, then Stop before any frame carries the new jobId. The stale
    // job-1 must NOT be cancelled; the deferred cancel resolves to job-2.
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "two");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    fireEvent.click(screen.getByRole("button", { name: /Stop/ }));
    expect(cancels).toEqual([]);
    act(() => sub().handlers.onResponse?.("…", { sessionId: "s", jobId: "job-2" }));
    expect(cancels).toEqual(["job-2"]);
  });

  it("renders a streamed error and re-enables Send", async () => {
    render(<ChatPane projectSlug="proj" />);
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "go");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() => sub().handlers.onError?.("the keeper exploded"));
    expect(await screen.findByText("the keeper exploded")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Send$/ })).toBeInTheDocument();
  });

  it("surfaces a failed completion's error message", async () => {
    render(<ChatPane projectSlug="proj" />);
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "go");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() =>
      sub().handlers.onComplete?.({ sessionId: "s", jobId: "j", success: false, error: "turn failed" }),
    );
    expect(await screen.findByText("turn failed")).toBeInTheDocument();
  });
});

describe("ChatPane: history hydration", () => {
  const history: HistoryMessage[] = [
    { role: "user", content: "earlier question", timestamp: "2026-06-21T10:00:00Z" },
    { role: "assistant", content: "earlier answer", timestamp: "2026-06-21T10:00:01Z" },
    {
      role: "tool",
      content: "",
      timestamp: "2026-06-21T10:00:02Z",
      toolCall: { toolName: "Read", output: "file body", isError: false },
    },
  ];

  it("hydrates a resumed session's transcript via loadHistory", async () => {
    const loadHistory = vi.fn().mockResolvedValue(historyResult(history));
    render(<ChatPane projectSlug="proj" initialSessionId="sess-1" loadHistory={loadHistory} />);
    await waitFor(() => expect(screen.getByText("earlier question")).toBeInTheDocument());
    expect(screen.getByText("earlier answer")).toBeInTheDocument();
    expect(loadHistory).toHaveBeenCalledWith("sess-1");
    // The tool turn renders its name.
    expect(screen.getByText("Read")).toBeInTheDocument();
  });

  // --- transcript render cap (issue #914) ------------------------------------

  it("says how many earlier messages the render cap withheld", async () => {
    const loadHistory = vi
      .fn()
      .mockResolvedValue(historyResult(history, { total: 1532, truncated: true }));
    render(<ChatPane projectSlug="proj" initialSessionId="sess-1" loadHistory={loadHistory} />);
    await waitFor(() => expect(screen.getByText("earlier question")).toBeInTheDocument());
    // 1532 total - 3 rendered. Silent truncation is the failure mode this guards.
    expect(screen.getByText(/1,529 earlier messages are not shown/)).toBeInTheDocument();
  });

  it("says nothing when the whole transcript fits", async () => {
    const loadHistory = vi.fn().mockResolvedValue(historyResult(history));
    render(<ChatPane projectSlug="proj" initialSessionId="sess-1" loadHistory={loadHistory} />);
    await waitFor(() => expect(screen.getByText("earlier question")).toBeInTheDocument());
    expect(screen.queryByText(/are not shown/)).not.toBeInTheDocument();
  });

  it("resolves a deep link ABOVE the cap instead of claiming the message is gone", async () => {
    // The capped window does NOT contain the target; the uncapped refetch does.
    const older = [{ role: "user", content: "the old one", uuid: "uuid-old" }];
    const loadHistory = vi.fn(async (_sid: string, limit?: number) =>
      limit === 0
        ? historyResult([...older, ...history])
        : historyResult(history, { total: 1532, truncated: true }),
    );
    render(
      <ChatPane
        projectSlug="proj"
        initialSessionId="sess-1"
        loadHistory={loadHistory}
        focusMessageUuid="uuid-old"
      />,
    );
    // It re-fetches uncapped (limit 0) rather than answering from the window…
    await waitFor(() => expect(loadHistory).toHaveBeenCalledWith("sess-1", 0));
    // …the message appears…
    await waitFor(() => expect(screen.getByText("the old one")).toBeInTheDocument());
    // …and the false "isn't in this chat any more" claim is never made.
    expect(screen.queryByText(/isn't in this chat any more/)).not.toBeInTheDocument();
  });

  it("still reports a genuinely missing deep-link target", async () => {
    const loadHistory = vi.fn(async (_sid: string, limit?: number) =>
      limit === 0
        ? historyResult(history)
        : historyResult(history, { total: 1532, truncated: true }),
    );
    render(
      <ChatPane
        projectSlug="proj"
        initialSessionId="sess-1"
        loadHistory={loadHistory}
        focusMessageUuid="uuid-never-existed"
      />,
    );
    await waitFor(() =>
      expect(screen.getByText(/isn't in this chat any more/)).toBeInTheDocument(),
    );
  });

  it("shows an error when history fails to load", async () => {
    const loadHistory = vi.fn().mockRejectedValue(new Error("gone"));
    render(<ChatPane projectSlug="proj" initialSessionId="sess-1" loadHistory={loadHistory} />);
    expect(await screen.findByText(/Could not load this chat's history/i)).toBeInTheDocument();
  });

  // Issue #106: CC-injected `role:"user"` transcript artifacts — the `/compact`
  // echo and the post-compaction continuation summary — must NOT render as the
  // user's own chat bubbles (they made a compacted chat look corrupted).
  it("renders compaction artifacts as markers, not raw user bubbles (#106)", async () => {
    const compactHistory: HistoryMessage[] = [
      { role: "user", content: "do the thing", timestamp: "2026-06-21T10:00:00Z" },
      {
        role: "user",
        content:
          "<command-name>/compact</command-name>\n            " +
          "<command-message>compact</command-message>\n            <command-args></command-args>",
        timestamp: "2026-06-21T10:00:01Z",
      },
      {
        role: "user",
        content:
          "This session is being continued from a previous conversation that ran out " +
          "of context. The summary below covers the earlier portion of the conversation." +
          "\n\nSummary:\n1. Primary Request and Intent: SEKRET-SUMMARY-BODY",
        timestamp: "2026-06-21T10:00:02Z",
      },
    ];
    const loadHistory = vi.fn().mockResolvedValue(historyResult(compactHistory));
    render(<ChatPane projectSlug="proj" initialSessionId="sess-c" loadHistory={loadHistory} />);

    // The genuine user message still renders.
    await waitFor(() => expect(screen.getByText("do the thing")).toBeInTheDocument());
    // The command echo renders as a "/compact" chip, not raw <command-name> XML.
    expect(screen.getByText("/compact")).toBeInTheDocument();
    expect(screen.queryByText(/command-name/)).not.toBeInTheDocument();
    // The continuation summary renders as a "conversation compacted" boundary,
    // with its machine-generated body tucked inside a <details> disclosure (still
    // in the DOM, but as a labelled boundary — not the user's own accent bubble).
    const boundary = screen.getByText(/conversation compacted/i);
    expect(boundary).toBeInTheDocument();
    expect(boundary.closest("details")).not.toBeNull();
    const summaryBody = screen.getByText(/SEKRET-SUMMARY-BODY/);
    expect(summaryBody.closest("details")).not.toBeNull();
  });

  // Issue #37: a Task/Agent tool call renders as a sub-agent block (type +
  // description) and lazy-loads its nested steps on first expand.
  it("renders a sub-agent block and lazy-loads its nested steps on expand", async () => {
    const withSubagent: HistoryMessage[] = [
      {
        role: "tool",
        content: "final sub-agent answer",
        timestamp: "2026-06-21T10:00:03Z",
        toolCall: {
          toolName: "Agent",
          output: "final sub-agent answer",
          isError: false,
          subagentType: "Explore",
          description: "map the features",
          toolUseId: "toolu_A",
          hasSubagent: true,
          // A FINISHED sub-agent — which is what this test is about. The duration
          // is the server's finished signal (it is withheld while the transcript
          // is still growing, #725), and it is what keeps the shared poll off this
          // card, so "not fetched until expanded" is a statement about laziness
          // rather than about the chat happening to be idle. Without it the
          // fixture models a still-RUNNING sub-agent, which is polled on sight.
          subagentDurationMs: 4_200,
        },
      },
    ];
    subagentMessages.mockResolvedValue([
      {
        role: "tool",
        content: "grep output",
        timestamp: "2026-06-21T10:00:04Z",
        toolCall: { toolName: "Grep", output: "grep output", isError: false },
      },
    ]);
    const loadHistory = vi.fn().mockResolvedValue(historyResult(withSubagent));
    render(<ChatPane projectSlug="proj" initialSessionId="sess-2" loadHistory={loadHistory} />);

    // Header shows the sub-agent type + description, not raw "Agent".
    const header = await screen.findByRole("button", { name: /Explore.*sub-agent.*map the features/i });
    expect(header).toBeInTheDocument();
    // Nested steps are NOT fetched until expanded.
    expect(subagentMessages).not.toHaveBeenCalled();

    await userEvent.click(header);
    await waitFor(() => expect(subagentMessages).toHaveBeenCalledWith("proj", "sess-2", "toolu_A"));
    // The nested step (a Grep tool block) renders inline.
    expect(await screen.findByText("Grep")).toBeInTheDocument();
  });

  // Issue #166: a sub-agent block shows its estimated cost next to the duration.
  it("renders the sub-agent's estimated cost next to the duration", async () => {
    const withCost: HistoryMessage[] = [
      {
        role: "tool",
        content: "final sub-agent answer",
        timestamp: "2026-06-21T10:00:03Z",
        toolCall: {
          toolName: "Agent",
          output: "final sub-agent answer",
          isError: false,
          subagentType: "Explore",
          description: "map the features",
          toolUseId: "toolu_A",
          hasSubagent: true,
          subagentDurationMs: 5_500,
          subagentCostUsd: 0.0234,
        },
      },
    ];
    const loadHistory = vi.fn().mockResolvedValue(historyResult(withCost));
    render(<ChatPane projectSlug="proj" initialSessionId="sess-3" loadHistory={loadHistory} />);

    // Both the duration (12.5s) and the ~$0.02 cost render in the header row.
    expect(await screen.findByText("5.5s")).toBeInTheDocument();
    expect(screen.getByText("~$0.02")).toBeInTheDocument();
  });

  it("renders no cost string when the sub-agent has no priced cost", async () => {
    const noCost: HistoryMessage[] = [
      {
        role: "tool",
        content: "final sub-agent answer",
        timestamp: "2026-06-21T10:00:03Z",
        toolCall: {
          toolName: "Agent",
          output: "final sub-agent answer",
          isError: false,
          subagentType: "Explore",
          description: "map the features",
          toolUseId: "toolu_A",
          hasSubagent: true,
          subagentDurationMs: 5_500,
          subagentCostUsd: null,
        },
      },
    ];
    const loadHistory = vi.fn().mockResolvedValue(historyResult(noCost));
    render(<ChatPane projectSlug="proj" initialSessionId="sess-4" loadHistory={loadHistory} />);

    expect(await screen.findByText("5.5s")).toBeInTheDocument();
    expect(screen.queryByText(/^~\$/)).not.toBeInTheDocument();
  });

  // herdctl#399: a foreground tool still in flight when the transcript is read is
  // emitted by core@5.24.0 as a `pending:true` tool message (empty output, no
  // duration). On rehydration it must render the SAME live "running" affordance
  // (#175) — a spinner + "Running…" — instead of vanishing or looking completed.
  it("renders a pending (in-flight) tool block as 'running' on history rehydration (#399)", async () => {
    const pendingHistory: HistoryMessage[] = [
      { role: "user", content: "do the slow thing", timestamp: "2026-06-21T10:00:00Z" },
      {
        role: "tool",
        content: "",
        timestamp: "2026-06-21T10:00:01Z",
        toolCall: { toolName: "Bash", inputSummary: "sleep 60", output: "", isError: false, pending: true },
      },
    ];
    const loadHistory = vi.fn().mockResolvedValue(historyResult(pendingHistory));
    render(<ChatPane projectSlug="proj" initialSessionId="sess-p" loadHistory={loadHistory} />);

    // The running affordance is present (spinner label + body), not a finished block.
    expect(await screen.findByText("running")).toBeInTheDocument();
    // The tool name still renders in the header.
    expect(screen.getByText("Bash")).toBeInTheDocument();
  });

  // A pending sub-agent (Agent/Task) shows the running SUB-AGENT box and is NOT
  // expandable — its transcript doesn't exist yet, so no nested-steps fetch fires.
  it("renders a pending sub-agent as a running, non-expandable SUB-AGENT box (#399)", async () => {
    subagentMessages.mockClear();
    const pendingAgent: HistoryMessage[] = [
      {
        role: "tool",
        content: "",
        timestamp: "2026-06-21T10:00:02Z",
        // Mirrors the live `chat:tool_start` frame + core@5.24.0's pending message:
        // toolName + inputSummary only, no subagentType/description/toolUseId yet.
        toolCall: { toolName: "Agent", inputSummary: "map the features", output: "", isError: false, pending: true },
      },
    ];
    const loadHistory = vi.fn().mockResolvedValue(historyResult(pendingAgent));
    render(<ChatPane projectSlug="proj" initialSessionId="sess-pa" loadHistory={loadHistory} />);

    // The SUB-AGENT badge + running spinner both render.
    expect(await screen.findByText("sub-agent")).toBeInTheDocument();
    expect(screen.getByText("running")).toBeInTheDocument();
    // Expanding a pending sub-agent must NOT try to load nested steps (no transcript).
    const header = screen.getByRole("button", { name: /sub-agent/i });
    await userEvent.click(header);
    expect(subagentMessages).not.toHaveBeenCalled();
  });
});

// Issue #36: a brand-new chat should announce its session id the moment it
// learns it (mid-stream), so the sidebar can show a pending entry immediately.
describe("ChatPane: onSessionStarted (issue #36)", () => {
  it("fires as soon as a new chat learns its session id, before completion — once", async () => {
    const onStarted = vi.fn();
    render(<ChatPane projectSlug="proj" onSessionStarted={onStarted} />);
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "go");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));

    act(() => sub().handlers.onResponse?.("streaming…", { sessionId: "sess-9", jobId: "j" }));
    expect(onStarted).toHaveBeenCalledWith("sess-9");

    // Further frames + completion must not fire it again.
    act(() => {
      sub().handlers.onResponse?.(" more", { sessionId: "sess-9", jobId: "j" });
      sub().handlers.onComplete?.({ sessionId: "sess-9", jobId: "j", success: true });
    });
    expect(onStarted).toHaveBeenCalledTimes(1);
  });

  it("does not fire for a resumed (existing) chat", async () => {
    const onStarted = vi.fn();
    const loadHistory = vi.fn().mockResolvedValue(historyResult([]));
    render(
      <ChatPane projectSlug="proj" initialSessionId="sess-existing" onSessionStarted={onStarted} loadHistory={loadHistory} />,
    );
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "go");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() => {
      sub().handlers.onResponse?.("reply", { sessionId: "sess-existing", jobId: "j" });
      sub().handlers.onComplete?.({ sessionId: "sess-existing", jobId: "j", success: true });
    });
    expect(onStarted).not.toHaveBeenCalled();
  });

  it("keeps the picked model when the new chat's id is mirrored into the URL mid-stream", async () => {
    const { rerender } = render(
      <ChatPane projectSlug="proj" projectModel="claude-opus-4-8" onSessionStarted={vi.fn()} />,
    );
    const select = (await screen.findByTitle(/Model for this chat/i)) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("claude-opus-4-8"));
    fireEvent.change(select, { target: { value: "claude-sonnet-4" } });

    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "go");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));

    // First streamed frame carries the new session id → onSessionStarted fires
    // and the parent mirrors that id into initialSessionId mid-stream (no
    // remount). The picker must NOT reset to the Opus default.
    act(() => sub().handlers.onResponse?.("hi", { sessionId: "sess-new", jobId: "j" }));
    rerender(
      <ChatPane
        projectSlug="proj"
        projectModel="claude-opus-4-8"
        initialSessionId="sess-new"
        onSessionStarted={vi.fn()}
        loadHistory={vi.fn().mockResolvedValue(historyResult([]))}
      />,
    );
    const after = (await screen.findByTitle(/Model for this chat/i)) as HTMLSelectElement;
    await waitFor(() => expect(after.value).toBe("claude-sonnet-4"));
  });
});

// Regression: issue #35 — since only one ChatPane is mounted per project, a
// still-streaming chat's frames can be routed here after the user switches
// away. A pane must apply only frames that belong to its own chat.
describe("ChatPane: session isolation (issue #35)", () => {
  it("an established chat ignores frames carrying a different session id", async () => {
    const loadHistory = vi.fn().mockResolvedValue(historyResult([]));
    render(<ChatPane projectSlug="proj" initialSessionId="sess-A" loadHistory={loadHistory} />);
    await screen.findByRole("button", { name: /^Send$/ });

    // A straggler from another chat (session B) must not render here.
    act(() => sub().handlers.onResponse?.("leaked from B", { sessionId: "sess-B", jobId: "jb" }));
    expect(screen.queryByText("leaked from B")).not.toBeInTheDocument();

    // Our own session's frame renders normally.
    act(() => sub().handlers.onResponse?.("belongs to A", { sessionId: "sess-A", jobId: "ja" }));
    expect(await screen.findByText("belongs to A")).toBeInTheDocument();
  });

  it("a fresh, unsent chat ignores another chat's leaked text and does not adopt its session", async () => {
    const onEstablished = vi.fn();
    render(<ChatPane projectSlug="proj" onSessionEstablished={onEstablished} />);
    await screen.findByRole("button", { name: /^Send$/ });

    // Chat A is still streaming; its frames get routed to this nascent pane.
    // Without a guard the text leaks in and the leaked chat:complete fires
    // onSessionEstablished — navigating the fresh chat onto A's session.
    act(() => {
      sub().handlers.onResponse?.("A's streamed text", { sessionId: "sess-A", jobId: "ja" });
      sub().handlers.onComplete?.({ sessionId: "sess-A", jobId: "ja", success: true });
    });
    expect(screen.queryByText("A's streamed text")).not.toBeInTheDocument();
    expect(onEstablished).not.toHaveBeenCalled();
  });

  it("a fresh chat accepts its OWN first frames once it has sent", async () => {
    const onEstablished = vi.fn();
    render(<ChatPane projectSlug="proj" onSessionEstablished={onEstablished} />);
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "hello");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));

    // Once we've sent, the turn's first frames (even before the id is known)
    // are ours and are adopted.
    act(() => {
      sub().handlers.onResponse?.("streaming reply", { sessionId: null, jobId: "j" });
      sub().handlers.onResponse?.(" continued", { sessionId: "sess-new", jobId: "j" });
      sub().handlers.onComplete?.({ sessionId: "sess-new", jobId: "j", success: true });
    });
    expect(await screen.findByText("streaming reply continued")).toBeInTheDocument();
    await waitFor(() => expect(onEstablished).toHaveBeenCalledWith("sess-new"));
  });
});

describe("ChatPane: model picker", () => {
  it("defaults the picker to the project's model and sends it", async () => {
    render(<ChatPane projectSlug="proj" projectModel="claude-sonnet-4" />);
    const select = (await screen.findByTitle(/Model for this chat/i)) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("claude-sonnet-4"));

    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "x");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    expect((sends[0].opts as { model?: string }).model).toBe("claude-sonnet-4");
  });

  it("a picked model is sent and persisted per chat", async () => {
    render(<ChatPane projectSlug="proj" projectModel="claude-opus-4-8" />);
    const select = (await screen.findByTitle(/Model for this chat/i)) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("claude-opus-4-8"));
    fireEvent.change(select, { target: { value: "claude-sonnet-4" } });

    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "x");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    expect((sends[0].opts as { model?: string }).model).toBe("claude-sonnet-4");
    // Persisted under the new-chat key (no session id yet).
    expect(localStorage.getItem("paddock:chatModel:new:proj")).toBe("claude-sonnet-4");
  });
});

describe("ChatPane: context meter", () => {
  it("shows a placeholder before any usage, then the meter after a completed turn", async () => {
    render(<ChatPane projectSlug="proj" />);
    expect(await screen.findByText("context: —")).toBeInTheDocument();

    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "x");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() =>
      sub().handlers.onComplete?.({
        sessionId: "s",
        jobId: "j",
        success: true,
        usage: {
          inputTokens: 100_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          contextTokens: 100_000,
          contextLimit: 1_000_000,
        },
      }),
    );
    // 100k / 1000k (10%)
    expect(await screen.findByText(/100k \/ 1000k \(10%\)/)).toBeInTheDocument();
  });

  it("seeds the meter from the transcript on opening a resumed chat", async () => {
    chatContext.mockResolvedValue({ contextTokens: 850_000, contextLimit: 1_000_000 });
    const loadHistory = vi.fn().mockResolvedValue(historyResult([]));
    render(<ChatPane projectSlug="proj" initialSessionId="sess-1" loadHistory={loadHistory} />);
    // 850k/1000k = 85% → amber warning text present.
    expect(await screen.findByText(/850k \/ 1000k \(85%\)/)).toBeInTheDocument();
  });
});

describe("ChatPane: preload toggle (issue #1)", () => {
  it("shows the preload checkbox only for a NEW project chat", async () => {
    const { rerender } = render(
      <ChatPane projectSlug="proj" preloadAvailable />,
    );
    expect(await screen.findByText(/Preload project context/i)).toBeInTheDocument();

    // Not shown for a resumed chat.
    rerender(<ChatPane projectSlug="proj" preloadAvailable initialSessionId="s1" loadHistory={vi.fn().mockResolvedValue(historyResult([]))} />);
    await waitFor(() =>
      expect(screen.queryByText(/Preload project context/i)).not.toBeInTheDocument(),
    );
  });

  it("disables the checkbox when no overview is available", async () => {
    render(<ChatPane projectSlug="proj" preloadAvailable={false} />);
    const cb = (await screen.findByRole("checkbox")) as HTMLInputElement;
    expect(cb).toBeDisabled();
  });

  it("sends preloadContext on the first turn of a new project chat when available + checked", async () => {
    render(<ChatPane projectSlug="proj" preloadAvailable />);
    await screen.findByRole("checkbox");
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "first");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    expect((sends[0].opts as { preloadContext?: boolean }).preloadContext).toBe(true);
  });
});

describe("ChatPane: draft persistence", () => {
  it("restores a persisted draft into the composer on mount", async () => {
    localStorage.setItem("paddock:draft:new:proj", "half-typed thought");
    render(<ChatPane projectSlug="proj" />);
    const box = (await screen.findByPlaceholderText(
      /Message Claude/i,
    )) as HTMLTextAreaElement;
    expect(box.value).toBe("half-typed thought");
    // A restored draft enables Send.
    expect(screen.getByRole("button", { name: /^Send$/ })).toBeEnabled();
  });

  it("keys a resumed chat's draft by its session id", async () => {
    localStorage.setItem("paddock:draft:sess-1", "resume this");
    const loadHistory = vi.fn().mockResolvedValue(historyResult([]));
    render(<ChatPane projectSlug="proj" initialSessionId="sess-1" loadHistory={loadHistory} />);
    const box = (await screen.findByPlaceholderText(
      /Message Claude/i,
    )) as HTMLTextAreaElement;
    expect(box.value).toBe("resume this");
  });

  it("persists the typed draft to localStorage as the user types", async () => {
    render(<ChatPane projectSlug="proj" />);
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "keep me");
    await waitFor(() =>
      expect(localStorage.getItem("paddock:draft:new:proj")).toBe("keep me"),
    );
  });

  it("clears the persisted draft on send", async () => {
    localStorage.setItem("paddock:draft:new:proj", "about to send");
    render(<ChatPane projectSlug="proj" />);
    const box = await screen.findByPlaceholderText(/Message Claude/i);
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe("about to send"));
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    expect(sends).toHaveLength(1);
    // The composer emptied and the stored draft was forgotten.
    expect((box as HTMLTextAreaElement).value).toBe("");
    await waitFor(() =>
      expect(localStorage.getItem("paddock:draft:new:proj")).toBeNull(),
    );
  });
});

describe("ChatPane: attachment persistence (#346)", () => {
  const STAGED = JSON.stringify([
    { id: "att-1", filename: "diagram.png", kind: "image" },
    { id: "att-2", filename: "notes.txt", kind: "text", size: 42 },
  ]);
  // A pre-session chat is keyed per NEW-CHAT INSTANCE since #728, not by slug
  // alone — the one shared "new:<slug>" key is how an abandoned chat's file
  // followed the next new chat. These tests seed through the key function rather
  // than a literal, so they keep testing #346's behaviour (a remount restores the
  // tray) instead of #728's key format.
  const NEW_CHAT_KEY = () => attachmentRefsKey(null, "proj");

  it("restores persisted attachment refs into the tray on mount (new chat)", async () => {
    localStorage.setItem(NEW_CHAT_KEY(), STAGED);
    render(<ChatPane projectSlug="proj" />);
    await screen.findByRole("button", { name: /^Send$/ });
    const tray = await screen.findByTestId("attachment-tray");
    expect(tray).toBeInTheDocument();
    expect(screen.getByText("diagram.png")).toBeInTheDocument();
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
    // A restored attachment (no text) enables Send on its own (#328).
    expect(screen.getByRole("button", { name: /^Send$/ })).toBeEnabled();
  });

  it("keys a resumed chat's attachments by its session id", async () => {
    localStorage.setItem("paddock:attachments:sess-1", STAGED);
    const loadHistory = vi.fn().mockResolvedValue(historyResult([]));
    render(
      <ChatPane
        projectSlug="proj"
        initialSessionId="sess-1"
        loadHistory={loadHistory}
      />,
    );
    expect(await screen.findByText("diagram.png")).toBeInTheDocument();
  });

  it("removing a staged attachment updates the persisted refs", async () => {
    localStorage.setItem(NEW_CHAT_KEY(), STAGED);
    render(<ChatPane projectSlug="proj" />);
    await screen.findByTestId("attachment-tray");
    const removeBtns = screen.getAllByTestId("attachment-remove");
    fireEvent.click(removeBtns[0]);
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem(NEW_CHAT_KEY()) ?? "[]");
      expect(stored.map((r: { id: string }) => r.id)).toEqual(["att-2"]);
    });
  });

  it("sends restored attachments and clears the persisted refs on send", async () => {
    localStorage.setItem(NEW_CHAT_KEY(), STAGED);
    render(<ChatPane projectSlug="proj" />);
    const box = await screen.findByPlaceholderText(/Message Claude/i);
    await screen.findByTestId("attachment-tray");
    await userEvent.type(box, "here you go");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    // The turn carried the restored attachment refs on the wire (#328).
    expect(sends).toHaveLength(1);
    const opts = sends[0].opts as { attachments?: Array<{ id: string }> };
    expect(opts.attachments?.map((a) => a.id)).toEqual(["att-1", "att-2"]);
    // The tray cleared and the stored refs were forgotten (mirrors draft clear).
    await waitFor(() =>
      expect(localStorage.getItem(NEW_CHAT_KEY())).toBeNull(),
    );
    expect(screen.queryByTestId("attachment-tray")).not.toBeInTheDocument();
  });
});

describe("ChatPane: attachment tray stays bounded (#909)", () => {
  const manyRefs = (n: number) =>
    JSON.stringify(
      Array.from({ length: n }, (_, i) => ({
        id: `att-${i}`,
        filename: `scan-${i}.pdf`,
        kind: "document",
        size: 1024,
      })),
    );
  const NEW_CHAT_KEY = () => attachmentRefsKey(null, "proj");

  // jsdom does no layout, so the height ceiling itself is proven in the E2E /
  // Playwright pass. What a unit test can pin is that the tray keeps the two
  // properties the fix depends on — a max-height and its own scroll container —
  // so a future restyle can't quietly drop them and re-clip the composer.
  it("renders the tray as a height-capped scroll container", async () => {
    localStorage.setItem(NEW_CHAT_KEY(), manyRefs(30));
    render(<ChatPane projectSlug="proj" />);
    const tray = await screen.findByTestId("attachment-tray");
    expect(tray.className).toMatch(/overflow-y-auto/);
    expect(tray.className).toMatch(/max-h-\[min\(9rem,28vh\)\]/);
  });

  // The actual user-visible guarantee: the textarea and Send are still rendered
  // (and enabled) with a tray full of files, rather than pushed out of the tree.
  it("keeps the composer textarea and Send reachable with a full tray", async () => {
    localStorage.setItem(NEW_CHAT_KEY(), manyRefs(55));
    render(<ChatPane projectSlug="proj" />);
    await screen.findByTestId("attachment-tray");
    expect(screen.getByPlaceholderText(/Message Claude/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Send$/ })).toBeEnabled();
  });

  it("summarises the count and clears the whole tray in one click", async () => {
    localStorage.setItem(NEW_CHAT_KEY(), manyRefs(55));
    render(<ChatPane projectSlug="proj" />);
    await screen.findByTestId("attachment-tray");
    expect(screen.getByTestId("attachment-tray-count")).toHaveTextContent("55 files attached");

    fireEvent.click(screen.getByTestId("attachment-tray-clear"));

    // Tray gone, and the persisted refs forgotten with it (#346's contract).
    await waitFor(() =>
      expect(screen.queryByTestId("attachment-tray")).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(localStorage.getItem(NEW_CHAT_KEY())).toBeNull());
  });

  it("omits the summary bar for a single attachment", async () => {
    localStorage.setItem(NEW_CHAT_KEY(), manyRefs(1));
    render(<ChatPane projectSlug="proj" />);
    await screen.findByTestId("attachment-tray");
    expect(screen.queryByTestId("attachment-tray-count")).not.toBeInTheDocument();
    expect(screen.queryByTestId("attachment-tray-clear")).not.toBeInTheDocument();
  });
});

describe("ChatPane: fork", () => {
  it("shows a 'Fork of <parent>' back-link and navigates to the parent on click", async () => {
    const onOpenForkParent = vi.fn();
    render(
      <ChatPane
        projectSlug="proj"
        initialSessionId="child-session"
        forkParent={{ sessionId: "parent-session", name: "bug fixes" }}
        onOpenForkParent={onOpenForkParent}
        loadHistory={vi.fn().mockResolvedValue(historyResult([]))}
      />,
    );
    await screen.findByRole("button", { name: /^Send$/ });
    expect(screen.getByText("Fork of")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "bug fixes" }));
    expect(onOpenForkParent).toHaveBeenCalledWith("parent-session");
  });

  it("auto-focuses the composer when autoFocus is set (e.g. right after forking)", async () => {
    render(
      <ChatPane
        projectSlug="proj"
        initialSessionId="child-session"
        autoFocus
        loadHistory={vi.fn().mockResolvedValue(historyResult([]))}
      />,
    );
    const box = await screen.findByPlaceholderText(/Message Claude/i);
    await waitFor(() => expect(box).toHaveFocus());
  });
});

describe("ChatPane: message boundaries", () => {
  it("splits the streamed text into separate assistant bubbles on a boundary", async () => {
    render(<ChatPane projectSlug="proj" />);
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "go");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() => {
      sub().handlers.onResponse?.("first message", { sessionId: "s", jobId: "j" });
      sub().handlers.onMessageBoundary?.({ sessionId: "s", jobId: "j" });
      sub().handlers.onResponse?.("second message", { sessionId: "s", jobId: "j" });
    });
    expect(screen.getByText("first message")).toBeInTheDocument();
    expect(screen.getByText("second message")).toBeInTheDocument();
  });

  // Regression: issue #30 — in a `text → tool → text → tool → text` turn every
  // text bubble kept a stuck streaming caret because sealStreaming only cleared
  // the trailing turn. The caret should sit only on the actively-streaming
  // segment (at most one), and none should remain once the turn completes.
  it("keeps at most one caret across tool-separated text and clears all on complete", async () => {
    const { container } = render(<ChatPane projectSlug="proj" />);
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "go");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));

    const meta = { sessionId: "s", jobId: "j" };
    const tool = (n: number) => ({
      toolName: `Bash-${n}`,
      output: "ok",
      isError: false,
    });

    act(() => {
      sub().handlers.onResponse?.("segment A", meta);
      sub().handlers.onToolCall?.(tool(1), meta);
      sub().handlers.onResponse?.("segment B", meta);
      sub().handlers.onToolCall?.(tool(2), meta);
      sub().handlers.onResponse?.("segment C", meta);
    });

    // All three segments render as separate bubbles...
    expect(screen.getByText("segment A")).toBeInTheDocument();
    expect(screen.getByText("segment B")).toBeInTheDocument();
    expect(screen.getByText("segment C")).toBeInTheDocument();
    // ...but only the actively-streaming last one carries a caret.
    expect(container.querySelectorAll(".streaming-caret")).toHaveLength(1);

    act(() => sub().handlers.onComplete?.({ ...meta, success: true }));

    // Turn done → no carets anywhere.
    expect(container.querySelectorAll(".streaming-caret")).toHaveLength(0);
  });
});

// Issue #175: an in-flight tool renders a pending "running" row the moment it
// starts (chat:tool_start), reconciled in place to the finished call when its
// chat:tool_call completion lands — never duplicated.
describe("ChatPane: in-flight tool calls (#175)", () => {
  const box = () => screen.getByPlaceholderText(/Message Claude/i);

  // Send a first message so the pane is streaming and adopts our frames.
  async function startTurn() {
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(box(), "go");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
  }

  it("renders a pending 'running' row on onToolStart, then reconciles it in place on onToolCall", async () => {
    render(<ChatPane projectSlug="proj" />);
    await startTurn();
    const meta = { sessionId: "sess-1", jobId: "job-1" };

    // The tool starts: a single pending row shows "running" and no output yet.
    act(() =>
      sub().handlers.onToolStart?.(
        { toolName: "Bash", inputSummary: "ls", toolUseId: "t1", output: "", isError: false, pending: true },
        meta,
      ),
    );
    expect(screen.getAllByText("Bash")).toHaveLength(1);
    expect(screen.getByText("running")).toBeInTheDocument();

    // The completion lands with the same toolUseId → the pending row is replaced
    // IN PLACE, not appended: still exactly one tool row, "running" gone.
    act(() =>
      sub().handlers.onToolCall?.(
        { toolName: "Bash", output: "hi", isError: false, toolUseId: "t1" },
        meta,
      ),
    );
    expect(screen.getAllByText("Bash")).toHaveLength(1);
    expect(screen.queryByText("running")).not.toBeInTheDocument();

    // The finished output is visible once the row is expanded.
    fireEvent.click(screen.getByRole("button", { name: /Bash/ }));
    expect(screen.getByText("hi")).toBeInTheDocument();
  });

  it("keeps the start frame's input when the completion, which carries none, reconciles the row", async () => {
    render(<ChatPane projectSlug="proj" />);
    await startTurn();
    const meta = { sessionId: "sess-1", jobId: "job-1" };

    act(() =>
      sub().handlers.onToolStart?.(
        {
          toolName: "WebFetch",
          toolUseId: "t1",
          input: { url: "https://a.example", prompt: "summarise" },
          output: "",
          isError: false,
          pending: true,
        },
        meta,
      ),
    );
    act(() =>
      sub().handlers.onToolCall?.(
        { toolName: "WebFetch", output: "fetched", isError: false, toolUseId: "t1" },
        meta,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: /WebFetch/ }));
    expect(screen.getByText("summarise")).toBeInTheDocument();
    expect(screen.getByText("fetched")).toBeInTheDocument();
  });

  it("dedups two onToolStart frames with the same toolUseId into a single pending row", async () => {
    render(<ChatPane projectSlug="proj" />);
    await startTurn();
    const meta = { sessionId: "sess-1", jobId: "job-1" };

    // A replayed start frame (e.g. reconnect gap replay) must NOT double-add.
    act(() => {
      sub().handlers.onToolStart?.(
        { toolName: "Bash", toolUseId: "t1", output: "", isError: false, pending: true },
        meta,
      );
      sub().handlers.onToolStart?.(
        { toolName: "Bash", toolUseId: "t1", output: "", isError: false, pending: true },
        meta,
      );
    });
    expect(screen.getAllByText("Bash")).toHaveLength(1);
    expect(screen.getByText("running")).toBeInTheDocument();
  });

  it("settles a pending row whose completion never arrives when the turn ends (#175 backstop)", async () => {
    render(<ChatPane projectSlug="proj" />);
    await startTurn();
    const meta = { sessionId: "sess-1", jobId: "job-1" };

    // A tool starts but its completion never lands on the main stream (a killed
    // turn, or a subagent's nested step herdctl streams via a sidechain session).
    act(() =>
      sub().handlers.onToolStart?.(
        { toolName: "Task", toolUseId: "orphan", output: "", isError: false, pending: true },
        meta,
      ),
    );
    expect(screen.getByText("running")).toBeInTheDocument();

    // Turn ends with no reconciling onToolCall → the spinner must not spin forever;
    // the row settles to a plain finished tool (still one row, no "running").
    act(() => sub().handlers.onComplete?.({ ...meta, success: true }));
    expect(screen.queryByText("running")).not.toBeInTheDocument();
    expect(screen.getAllByText("Task")).toHaveLength(1);
  });

  it("settles a pending row on turn error too (#175 backstop)", async () => {
    render(<ChatPane projectSlug="proj" />);
    await startTurn();
    const meta = { sessionId: "sess-1", jobId: "job-1" };

    act(() =>
      sub().handlers.onToolStart?.(
        { toolName: "Task", toolUseId: "orphan", output: "", isError: false, pending: true },
        meta,
      ),
    );
    expect(screen.getByText("running")).toBeInTheDocument();

    act(() => sub().handlers.onError?.("stream blew up"));
    expect(screen.queryByText("running")).not.toBeInTheDocument();
  });
});

// Issue #91: a single message can be queued mid-turn and auto-sends when the
// current turn completes. Mirrors Claude Code's one-slot, append-on-resubmit
// model.
describe("ChatPane: message queue (issue #91)", () => {
  const box = () => screen.getByPlaceholderText(/Message Claude|Queue a message/i);

  // Send a first message and drive the turn into the streaming state.
  async function startTurn() {
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(box(), "first turn");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    // Anchor the job id so Stop can cancel by id.
    act(() => sub().handlers.onResponse?.("…", { sessionId: "s", jobId: "job-1" }));
    expect(screen.getByRole("button", { name: /Stop/ })).toBeInTheDocument();
  }

  it("queues a message while streaming instead of sending it", async () => {
    render(<ChatPane projectSlug="proj" />);
    await startTurn();

    await userEvent.type(box(), "follow up");
    fireEvent.keyDown(box(), { key: "Enter" });

    // No second send went out — the turn is still in flight.
    expect(sends).toHaveLength(1);
    // The queued toolbar surfaces it, and the composer cleared.
    expect(screen.getByText("queued")).toBeInTheDocument();
    expect(screen.getByText("follow up")).toBeInTheDocument();
    expect((box() as HTMLTextAreaElement).value).toBe("");
  });

  it("does NOT self-send on completion — the server owns auto-send (#245)", async () => {
    render(
      <ChatPane projectSlug="proj" initialSessionId="s" loadHistory={vi.fn().mockResolvedValue(historyResult([]))} />,
    );
    await startTurn();
    await userEvent.type(box(), "the queued one");
    fireEvent.keyDown(box(), { key: "Enter" });
    // The queue was persisted to the server (which now owns auto-send).
    expect(queuedSets.at(-1)).toMatchObject({ sessionId: "s", text: "the queued one" });

    // Turn completes. The client must NOT send the queue itself (no double-send):
    // still just the one turn it started.
    act(() => sub().handlers.onComplete?.({ sessionId: "s", jobId: "job-1", success: true }));
    expect(sends).toHaveLength(1);

    // The server drains + streams the follow-up, then signals the flush with the
    // text: the client renders it as the user bubble and clears the toolbar.
    act(() => sub().handlers.onQueuedFlushed?.({ text: "the queued one" }));
    await waitFor(() => expect(screen.queryByText("queued")).not.toBeInTheDocument());
    expect(screen.getByText("the queued one")).toBeInTheDocument();
    // Still no client-originated send for the queued message.
    expect(sends).toHaveLength(1);
  });

  it("persists the queued message across a remount and hydrates it back (#197)", async () => {
    const loadHistory = vi.fn().mockResolvedValue(historyResult([]));
    const { unmount } = render(
      <ChatPane projectSlug="proj" initialSessionId="s1" loadHistory={loadHistory} />,
    );
    await screen.findByRole("button", { name: /^Send$/ });
    // Put a turn in flight, then queue a follow-up.
    await userEvent.type(box(), "first turn");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() => sub().handlers.onResponse?.("…", { sessionId: "s1", jobId: "job-1" }));
    await userEvent.type(box(), "remembered follow-up");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(screen.getByText("queued")).toBeInTheDocument();
    // It's persisted under the session-keyed slot.
    expect(localStorage.getItem("paddock:queued:s1")).toBe("remembered follow-up");

    // Navigating away unmounts the pane — the queued message must NOT be lost.
    unmount();
    render(
      <ChatPane projectSlug="proj" initialSessionId="s1" loadHistory={loadHistory} />,
    );
    // Re-opening the chat restores the queued toolbar + its text.
    expect(await screen.findByText("queued")).toBeInTheDocument();
    expect(screen.getByText("remembered follow-up")).toBeInTheDocument();
  });

  it("clears the persisted queued message once it flushes (#197)", async () => {
    render(
      <ChatPane projectSlug="proj" initialSessionId="s1" loadHistory={vi.fn().mockResolvedValue(historyResult([]))} />,
    );
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(box(), "first turn");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() => sub().handlers.onResponse?.("…", { sessionId: "s1", jobId: "job-1" }));
    await userEvent.type(box(), "flush me");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(localStorage.getItem("paddock:queued:s1")).toBe("flush me");
    // The server auto-sent it and signals the flush → the persisted slot (text +
    // its #245/#736 queue id) is forgotten.
    expect(localStorage.getItem("paddock:queuedqid:s1")).not.toBeNull();
    act(() => sub().handlers.onQueuedFlushed?.({ text: "flush me" }));
    await waitFor(() => expect(localStorage.getItem("paddock:queued:s1")).toBeNull());
    expect(localStorage.getItem("paddock:queuedqid:s1")).toBeNull();
  });

  it("appends to the queued message on re-submit (single slot) and persists it (#245)", async () => {
    render(
      <ChatPane projectSlug="proj" initialSessionId="s" loadHistory={vi.fn().mockResolvedValue(historyResult([]))} />,
    );
    await startTurn();
    await userEvent.type(box(), "line A");
    fireEvent.keyDown(box(), { key: "Enter" });
    await userEvent.type(box(), "line B");
    fireEvent.keyDown(box(), { key: "Enter" });

    // Still one queued message; toolbar shows the first line only.
    expect(screen.getByText("line A")).toBeInTheDocument();
    // The single slot was appended and pushed to the server as one message for it
    // to auto-send (with a single stable identity — the two enqueues share a ts).
    expect(queuedSets.at(-1)).toMatchObject({ sessionId: "s", text: "line A\nline B" });
  });

  it("renders the shared queue when ANOTHER client queues on this chat (#629)", async () => {
    render(<ChatPane projectSlug="proj" initialSessionId="s" loadHistory={vi.fn().mockResolvedValue(historyResult([]))} />);
    await startTurn();
    await userEvent.type(box(), "from this tab");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(screen.getByText("from this tab")).toBeInTheDocument();

    // The server merged a second client's queue into the chat's one slot and
    // announced the result. Pre-#629 nothing was announced at all: the other
    // client's queue silently REPLACED this one, and this pane went on showing a
    // message that no longer existed anywhere.
    act(() =>
      sub().handlers.onQueuedState?.({ text: "from this tab\nfrom the phone", qid: "slot-1" }),
    );
    expect(screen.getByText("from this tab")).toBeInTheDocument();
    expect(screen.getByText(/characters/)).toBeInTheDocument();

    // And this pane now speaks for the shared slot: its next edit carries the
    // slot's id, so it updates that slot instead of appending beside it.
    await userEvent.type(box(), "and one more");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(queuedSets.at(-1)).toMatchObject({
      sessionId: "s",
      text: "from this tab\nfrom the phone\nand one more",
      qid: "slot-1",
    });
  });

  it("clears the queue toolbar when the server says the shared slot is empty (#629)", async () => {
    render(<ChatPane projectSlug="proj" initialSessionId="s" loadHistory={vi.fn().mockResolvedValue(historyResult([]))} />);
    await startTurn();
    await userEvent.type(box(), "queued somewhere else"); 
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(screen.getByText("queued somewhere else")).toBeInTheDocument();

    act(() => sub().handlers.onQueuedState?.({ text: null }));
    await waitFor(() => expect(screen.queryByText("queued somewhere else")).not.toBeInTheDocument());
  });

  it("shows a '+N characters' hint only when the queued message spans more than one line", async () => {
    render(<ChatPane projectSlug="proj" />);
    await startTurn();

    // A single-line queued message has nothing hidden → no counter.
    await userEvent.type(box(), "one liner");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(screen.queryByText(/character/)).not.toBeInTheDocument();

    // Appending a second line hides it behind the first → surface the count.
    await userEvent.type(box(), "second");
    fireEvent.keyDown(box(), { key: "Enter" });
    // "one liner" + "\n" + "second" hides 7 characters (newline + "second").
    expect(screen.getByText("+7 characters")).toBeInTheDocument();
  });

  it("never sends the queued message ITSELF on a completion — the server owns that", async () => {
    // The client stopped flushing its own queue in #245: a completion arriving
    // while the socket was down never fired the client-side flush (a stranding
    // path), and while it was up, client and server both sent it. This pane now
    // only reflects what the server tells it — it renders the queue and acts on
    // the server's frames (`chat:queued_flushed` when it was sent,
    // `chat:queued_returned` when a Stop handed it back) — and puts nothing on
    // the wire off a completion, cancelled or otherwise.
    render(<ChatPane projectSlug="proj" />);
    await startTurn();
    await userEvent.type(box(), "should not fire");
    fireEvent.keyDown(box(), { key: "Enter" });

    fireEvent.click(screen.getByRole("button", { name: /Stop/ }));
    expect(cancels).toEqual(["job-1"]);
    act(() => sub().handlers.onComplete?.({ sessionId: "s", jobId: "job-1", success: true }));

    expect(sends).toHaveLength(1);
    // Still on screen: a completion alone changes nothing here. The chip clears
    // when the SERVER says what happened to the queue — after a Stop that is
    // `chat:queued_returned`, tested below.
    expect(screen.getByText("should not fire")).toBeInTheDocument();
  });

  it("a Stop hands the queued message back to THIS composer, not to the transcript (#751)", async () => {
    render(<ChatPane projectSlug="proj" initialSessionId="s1" loadHistory={vi.fn().mockResolvedValue(historyResult([]))} />);
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(box(), "first turn");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() => sub().handlers.onResponse?.("…", { sessionId: "s1", jobId: "job-1" }));
    await userEvent.type(box(), "the follow-up");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(screen.getByText("the follow-up")).toBeInTheDocument();

    // The user pressed Stop; the server hands the message back rather than
    // sending it. Stop means "give me control back", so it lands in the composer
    // where the user decides what happens to it.
    act(() => sub().handlers.onQueuedReturned?.({ text: "the follow-up" }));

    expect(box()).toHaveValue("the follow-up");
    // Not queued any more, and NOT rendered as a sent user bubble — it wasn't sent.
    expect(screen.queryByText("queued")).not.toBeInTheDocument();
    expect(sends).toHaveLength(1);
    // It survives a reload as an ordinary composer draft (the same writeDraft
    // effect that persists anything typed), and is gone from the queued slot.
    await waitFor(() => expect(localStorage.getItem("paddock:draft:s1")).toBe("the follow-up"));
    expect(localStorage.getItem("paddock:queued:s1")).toBeNull();
  });

  it("a returned message merges with whatever was already typed", async () => {
    render(<ChatPane projectSlug="proj" initialSessionId="s1" loadHistory={vi.fn().mockResolvedValue(historyResult([]))} />);
    await screen.findByRole("button", { name: /^Send$/ });
    await userEvent.type(box(), "first turn");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() => sub().handlers.onResponse?.("…", { sessionId: "s1", jobId: "job-1" }));
    await userEvent.type(box(), "queued line");
    fireEvent.keyDown(box(), { key: "Enter" });
    // The user starts typing something else while the turn runs, then Stops.
    await userEvent.type(box(), "half-typed thought");

    act(() => sub().handlers.onQueuedReturned?.({ text: "queued line" }));

    // Same rule the queue bar's Edit button has always used: the returned message
    // goes above the draft in progress, so neither is lost and the order matches
    // when they were written.
    expect(box()).toHaveValue("queued line\nhalf-typed thought");
  });

  it("tells the OTHER client why the shared chip vanished (#751)", async () => {
    render(<ChatPane projectSlug="proj" initialSessionId="s1" loadHistory={vi.fn().mockResolvedValue(historyResult([]))} />);
    await startTurn();
    await userEvent.type(box(), "queued somewhere"); 
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(screen.getByText("queued somewhere")).toBeInTheDocument();

    // Someone else pressed Stop and took the message back to THEIR composer. This
    // pane must not paste it into its own — but a chip disappearing with no
    // explanation is the same silence that made a second client's overwrite bite.
    act(() => sub().handlers.onQueuedState?.({ text: null, reason: "returned" }));

    await waitFor(() => expect(screen.queryByText("queued somewhere")).not.toBeInTheDocument());
    expect(screen.getByText(/went back to the composer/i)).toBeInTheDocument();
    // Not in this composer, and not in the transcript as a sent message.
    expect(box()).toHaveValue("");
    expect(sends).toHaveLength(1);
  });

  it("holds the queue when the turn errors (does not auto-send)", async () => {
    render(<ChatPane projectSlug="proj" />);
    await startTurn();
    await userEvent.type(box(), "held on error");
    fireEvent.keyDown(box(), { key: "Enter" });

    act(() => sub().handlers.onError?.("boom"));
    expect(sends).toHaveLength(1);
    expect(screen.getByText("held on error")).toBeInTheDocument();
  });

  it("Clear discards the queued message", async () => {
    render(<ChatPane projectSlug="proj" />);
    await startTurn();
    await userEvent.type(box(), "discard me");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(screen.getByText("discard me")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Remove queued message/i }));
    expect(screen.queryByText("queued")).not.toBeInTheDocument();

    // Completing the turn now sends nothing extra.
    act(() => sub().handlers.onComplete?.({ sessionId: "s", jobId: "job-1", success: true }));
    expect(sends).toHaveLength(1);
  });

  it("Edit pops the message back into the composer and cancels the pending auto-send", async () => {
    render(<ChatPane projectSlug="proj" />);
    await startTurn();
    await userEvent.type(box(), "edit me");
    fireEvent.keyDown(box(), { key: "Enter" });

    fireEvent.click(screen.getByRole("button", { name: /Edit/ }));
    // Popped back into the textarea; the toolbar cleared.
    await waitFor(() => expect((box() as HTMLTextAreaElement).value).toBe("edit me"));
    expect(screen.queryByText("queued")).not.toBeInTheDocument();

    // The turn finishing mid-edit must NOT fire it in the background.
    act(() => sub().handlers.onComplete?.({ sessionId: "s", jobId: "job-1", success: true }));
    expect(sends).toHaveLength(1);
  });

  it("persists a queued slash command to the server for it to route (#245)", async () => {
    render(<ChatPane projectSlug="proj" initialSessionId="s" loadHistory={vi.fn().mockResolvedValue(historyResult([]))} />);
    await startTurn();
    await userEvent.type(box(), "/compact");
    fireEvent.keyDown(box(), { key: "Enter" });

    // The client just persists the queued command; the SERVER drains it and routes
    // a leading-slash message through the command path (covered server-side). The
    // client never self-sends it on completion.
    expect(queuedSets.at(-1)).toMatchObject({ sessionId: "s", text: "/compact" });
    act(() => sub().handlers.onComplete?.({ sessionId: "s", jobId: "job-1", success: true }));
    expect(commands).toHaveLength(0);
    expect(sends).toHaveLength(1);
  });
});

// Issue #365: the voice-dictation mic must stay interactive while a turn is
// streaming, and a clip dictated mid-turn must land in the composer and follow
// the SAME single-slot queue path a typed follow-up does (queue now, flush after
// the turn) — rather than being locked out precisely when hands-free queuing is
// most useful.
describe("ChatPane: voice-dictation while streaming (issue #365)", () => {
  const box = () => screen.getByPlaceholderText(/Message Claude|Queue a message/i);

  /** A controllable fake MediaRecorder whose stop() emits a chunk + fires onstop. */
  class FakeMediaRecorder {
    state: "inactive" | "recording" = "inactive";
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    mimeType = "audio/webm";
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["audio"], { type: this.mimeType }) });
      this.onstop?.();
    }
    static isTypeSupported() {
      return true;
    }
  }

  // Put the browser into a secure/mic-capable context so the mic renders live.
  function enableMicSupport() {
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    (window as unknown as { MediaRecorder: unknown }).MediaRecorder = FakeMediaRecorder;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
    });
  }

  it("keeps the mic interactive mid-turn and routes a dictated clip into the queue", async () => {
    enableMicSupport();
    transcriptionStatus.mockResolvedValue({ available: true, mode: "remote" as const, model: "base" });
    transcribe.mockResolvedValue("dictated follow up");

    render(<ChatPane projectSlug="proj" initialSessionId="s" loadHistory={vi.fn().mockResolvedValue(historyResult([]))} />);
    await screen.findByRole("button", { name: /^Send$/ });

    // Drive a turn into the streaming state (mirrors the queue-tests' startTurn).
    await userEvent.type(box(), "first turn");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() => sub().handlers.onResponse?.("…", { sessionId: "s", jobId: "job-1" }));
    expect(screen.getByRole("button", { name: /Stop/ })).toBeInTheDocument();

    // The mic is NOT disabled while the turn streams (the bug: it was greyed out).
    const mic = await screen.findByRole("button", { name: /record a voice message/i });
    expect(mic).toBeEnabled();

    // Dictate: click to record, click to stop → transcription resolves and the
    // text lands in the composer draft, exactly like typing would.
    await act(async () => {
      fireEvent.click(mic);
    });
    await act(async () => {
      fireEvent.click(mic);
    });
    await waitFor(() =>
      expect((box() as HTMLTextAreaElement).value).toBe("dictated follow up"),
    );

    // Submitting mid-turn follows the existing single-slot queue path: it queues
    // (no second live send) and is persisted to the server for auto-flush.
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(sends).toHaveLength(1);
    expect(screen.getByText("queued")).toBeInTheDocument();
    expect(screen.getByText("dictated follow up")).toBeInTheDocument();
    expect(queuedSets.at(-1)).toMatchObject({ sessionId: "s", text: "dictated follow up" });
    expect((box() as HTMLTextAreaElement).value).toBe("");

    // The server owns auto-send; the client must not self-send on completion.
    act(() => sub().handlers.onComplete?.({ sessionId: "s", jobId: "job-1", success: true }));
    expect(sends).toHaveLength(1);
  });
});

// Issue #301, Layer 2 — a KILLED/STOPPED background-task notification renders a
// distinct "keeper is idle" affordance with a one-click Continue that re-drives
// the hung keeper (vs. the neutral pill a completed task shows).
describe("ChatPane: killed background-task recovery (#301)", () => {
  const killed = [
    "<task-notification>",
    "<task-id>bmkcnswna</task-id>",
    "<status>killed</status>",
    "<summary>Background command killed</summary>",
    "</task-notification>",
  ].join("\n");
  const killedHistory: HistoryMessage[] = [
    { role: "user", content: "run a long build in the background", timestamp: "2026-07-18T10:00:00Z" },
    { role: "assistant", content: "on it", timestamp: "2026-07-18T10:00:01Z" },
    { role: "user", content: killed, timestamp: "2026-07-18T10:00:05Z" },
  ];

  it("renders the amber affordance + a Continue button (surface ON)", async () => {
    const loadHistory = vi.fn().mockResolvedValue(historyResult(killedHistory));
    render(
      <ChatPane projectSlug="proj" initialSessionId="sess-k" loadHistory={loadHistory} />,
    );
    const notice = await screen.findByText(/background task was terminated at the turn boundary/i);
    expect(notice).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /continue/i })).toBeInTheDocument();
  });

  it("clicking Continue injects a re-drive via chatClient.continueChat", async () => {
    const loadHistory = vi.fn().mockResolvedValue(historyResult(killedHistory));
    render(
      <ChatPane projectSlug="proj" initialSessionId="sess-k" loadHistory={loadHistory} />,
    );
    const btn = await screen.findByRole("button", { name: /^continue$/i });
    await userEvent.click(btn);
    expect(continues).toEqual([{ slug: "proj", sessionId: "sess-k" }]);
  });

  it("hides the Continue button when the per-project surface override is OFF", async () => {
    const loadHistory = vi.fn().mockResolvedValue(historyResult(killedHistory));
    render(
      <ChatPane
        projectSlug="proj"
        initialSessionId="sess-k"
        loadHistory={loadHistory}
        projectRecovery={{ surfaceKilledTask: false }}
      />,
    );
    // The explanatory notice still shows (visibility), but no re-drive button.
    await screen.findByText(/background task was terminated at the turn boundary/i);
    expect(screen.queryByRole("button", { name: /^continue$/i })).not.toBeInTheDocument();
  });

  it("respects the instance default from /api/models when no project override", async () => {
    getModels.mockResolvedValue({
      ...MODELS,
      recoveryDefault: {
        surfaceKilledTask: false,
        autoReDrive: false,
        debounceMs: 5000,
        maxRetries: 1,
      },
    });
    const loadHistory = vi.fn().mockResolvedValue(historyResult(killedHistory));
    render(
      <ChatPane projectSlug="proj" initialSessionId="sess-k" loadHistory={loadHistory} />,
    );
    await screen.findByText(/background task was terminated at the turn boundary/i);
    // Instance default OFF → no button (until a project override flips it back on).
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /^continue$/i })).not.toBeInTheDocument(),
    );
  });

  it("a COMPLETED notification stays a neutral pill (no recovery affordance)", async () => {
    const completed = [
      "<task-notification>",
      "<task-id>done1</task-id>",
      "<status>completed</status>",
      "<summary>Background command completed</summary>",
      "</task-notification>",
    ].join("\n");
    const loadHistory = vi.fn().mockResolvedValue(historyResult([
      { role: "user", content: completed, timestamp: "2026-07-18T10:00:05Z" },
    ] as HistoryMessage[]));
    render(
      <ChatPane projectSlug="proj" initialSessionId="sess-c" loadHistory={loadHistory} />,
    );
    await screen.findByText("Background command completed");
    expect(
      screen.queryByText(/background task was terminated at the turn boundary/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^continue$/i })).not.toBeInTheDocument();
  });
});

// Issue #329 — a turn that dead-ends without a normal reply (usage-limit hit,
// max-turns cap, or an error) surfaces a distinct inline notice instead of a
// silently-dead chat.
describe("ChatPane: turn-notice surfacing (#329)", () => {
  it("renders a server-appended usage-limit notice on reload, with the reset time and NO retry", async () => {
    const loadHistory = vi.fn().mockResolvedValue(historyResult([
      { role: "user", content: "hi?", timestamp: "2026-07-19T23:05:00Z" },
      {
        role: "assistant",
        content: "",
        timestamp: "2026-07-19T23:06:14Z",
        uuid: "notice-sess-u",
        notice: {
          kind: "usage_limit",
          message: "You've hit your session limit · resets 7:10pm (America/New_York)",
          resetTime: "7:10pm (America/New_York)",
          retryable: false,
        },
      },
    ] as HistoryMessage[]));
    render(
      <ChatPane projectSlug="proj" initialSessionId="sess-u" loadHistory={loadHistory} />,
    );
    expect(await screen.findByText(/Session limit reached/i)).toBeInTheDocument();
    expect(screen.getByText(/after the quota resets/i)).toBeInTheDocument();
    // Not retryable — a usage limit only clears on reset.
    expect(screen.queryByRole("button", { name: /retry|continue/i })).not.toBeInTheDocument();
  });

  it("surfaces a LIVE error notice with a Retry button (recovery enabled)", async () => {
    const loadHistory = vi.fn().mockResolvedValue(historyResult([] as HistoryMessage[]));
    render(
      <ChatPane projectSlug="proj" initialSessionId="sess-e" loadHistory={loadHistory} />,
    );
    await waitFor(() => expect(sub()).toBeTruthy());
    act(() =>
      sub().handlers.onNotice?.(
        {
          kind: "error",
          message: "Claude's turn failed before producing a reply.",
          detail: "error_during_execution",
          retryable: true,
        },
        { sessionId: "sess-e", jobId: "job-e" },
      ),
    );
    expect(await screen.findByText(/The turn failed/i)).toBeInTheDocument();
    expect(screen.getByText("error_during_execution")).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: /^retry$/i });
    await userEvent.click(retry);
    expect(continues).toEqual([{ slug: "proj", sessionId: "sess-e" }]);
  });

  it("surfaces a LIVE max-turns notice with a Continue button", async () => {
    const loadHistory = vi.fn().mockResolvedValue(historyResult([] as HistoryMessage[]));
    render(
      <ChatPane projectSlug="proj" initialSessionId="sess-m" loadHistory={loadHistory} />,
    );
    await waitFor(() => expect(sub()).toBeTruthy());
    act(() =>
      sub().handlers.onNotice?.(
        {
          kind: "max_turns",
          message: "Claude reached its turn limit before finishing this turn.",
          detail: "error_max_turns",
          retryable: true,
        },
        { sessionId: "sess-m", jobId: "job-m" },
      ),
    );
    expect(await screen.findByText(/Turn limit reached/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^continue$/i })).toBeInTheDocument();
  });
});

/**
 * The stop-task hold and its watchdog (#848).
 *
 * Every exit from `stopping…` depends on a frame arriving. `chat:stop_task_result`
 * is unicast and carries no `Routing`, so — unlike a turn frame — the hub neither
 * buffers nor replays it: a socket drop between the send and the reply loses it
 * outright, and the row is left greyed with its button DISABLED and no way back.
 * The registry-pruning effect cannot rescue that, because a task that never died
 * never leaves the registry.
 *
 * These drive the pane against a mock that can simply decline to answer, which
 * is the only way to reproduce a lost frame.
 */
describe("ChatPane: stopping background work (#848)", () => {
  const TASK = {
    id: "task_1",
    type: "local_bash",
    role: "shell",
    description: "wait for CI",
    command: "wait for CI",
    startedAt: Date.now() - 5_000,
    stoppable: true,
  };

  /** Mount with a live session and one background shell in the bar. */
  const mountWithTask = async () => {
    render(<ChatPane projectSlug="proj" initialSessionId="sess-1" />);
    await act(async () => {
      bgCb?.([TASK]);
    });
    return screen.getByTestId("running-task-cancel");
  };

  it("sends the stop and holds the row, without removing it", async () => {
    const btn = await mountWithTask();
    fireEvent.click(btn);

    expect(stopTaskCalls).toEqual([{ sessionId: "sess-1", taskId: "task_1" }]);
    expect(screen.getByText("stopping…")).toBeInTheDocument();
    expect(screen.getByTestId("running-task-row")).toBeInTheDocument();
    expect(screen.getByTestId("running-task-cancel")).toBeDisabled();
  });

  it("keeps holding while the server says `stopping` — the notification ends it", async () => {
    const btn = await mountWithTask();
    fireEvent.click(btn);
    await act(async () => {
      stopResultCb?.({ taskId: "task_1", outcome: "stopping" });
    });
    expect(screen.getByText("stopping…")).toBeInTheDocument();

    // The eviction arrives as an ordinary background update with the task gone.
    await act(async () => {
      bgCb?.([]);
    });
    expect(screen.queryByTestId("running-work")).not.toBeInTheDocument();
  });

  it("shows `can't stop` with the reason when the stop is REFUSED", async () => {
    const btn = await mountWithTask();
    fireEvent.click(btn);
    await act(async () => {
      stopResultCb?.({ taskId: "task_1", outcome: "error", message: "unsupported_type" });
    });

    expect(screen.getByText("can't stop")).toBeInTheDocument();
    expect(screen.queryByText("stopping…")).not.toBeInTheDocument();
    // Still running, so the button comes back for a retry.
    expect(screen.getByTestId("running-task-cancel")).toBeEnabled();
  });

  it("settles quietly on `gone`, with no alarm", async () => {
    const btn = await mountWithTask();
    fireEvent.click(btn);
    await act(async () => {
      stopResultCb?.({ taskId: "task_1", outcome: "gone" });
      // The server drops the row from its own registry, so it leaves normally.
      bgCb?.([]);
    });
    expect(screen.queryByText("can't stop")).not.toBeInTheDocument();
    expect(screen.queryByTestId("running-work")).not.toBeInTheDocument();
  });

  describe("the watchdog on a lost reply", () => {
    beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
    afterEach(() => vi.useRealTimers());

    it("hands the button back if NOTHING ever answers", async () => {
      // The bug this exists for: the reply is lost, the task never dies, so no
      // frame of any kind is coming and the row would be stuck forever.
      const btn = await mountWithTask();
      fireEvent.click(btn);
      expect(screen.getByTestId("running-task-cancel")).toBeDisabled();

      await act(async () => {
        vi.advanceTimersByTime(STOP_TIMEOUT_MS);
      });

      expect(screen.queryByText("stopping…")).not.toBeInTheDocument();
      const after = screen.getByTestId("running-task-cancel");
      expect(after).toBeEnabled();
      expect(after).toHaveAttribute("title", expect.stringContaining(STOP_TIMEOUT_MESSAGE));
      // The row is still there — the task was never confirmed dead.
      expect(screen.getByTestId("running-task-row")).toBeInTheDocument();
    });

    it("fires even after the server accepted, since acceptance is not death", async () => {
      // A task that takes the kill and then does not die strands the row exactly
      // the same way, which is the fifteen-wedged-shells case.
      const btn = await mountWithTask();
      fireEvent.click(btn);
      await act(async () => {
        stopResultCb?.({ taskId: "task_1", outcome: "stopping" });
      });
      await act(async () => {
        vi.advanceTimersByTime(STOP_TIMEOUT_MS);
      });
      expect(screen.getByTestId("running-task-cancel")).toBeEnabled();
    });

    it("does NOT fire once a real answer has landed", async () => {
      const btn = await mountWithTask();
      fireEvent.click(btn);
      await act(async () => {
        stopResultCb?.({ taskId: "task_1", outcome: "error", message: "unsupported_type" });
      });
      await act(async () => {
        vi.advanceTimersByTime(STOP_TIMEOUT_MS * 2);
      });
      // The refusal's own message survives; the watchdog did not overwrite it.
      expect(screen.getByTestId("running-task-cancel")).toHaveAttribute(
        "title",
        expect.stringContaining("unsupported_type"),
      );
    });

    it("retrying after a timeout re-arms cleanly", async () => {
      const btn = await mountWithTask();
      fireEvent.click(btn);
      await act(async () => {
        vi.advanceTimersByTime(STOP_TIMEOUT_MS);
      });
      stopTaskCalls.length = 0;

      fireEvent.click(screen.getByTestId("running-task-cancel"));
      // The stale failure is cleared, a fresh request goes out, and the row is
      // held again rather than still showing the previous timeout.
      expect(stopTaskCalls).toEqual([{ sessionId: "sess-1", taskId: "task_1" }]);
      expect(screen.getByText("stopping…")).toBeInTheDocument();
    });
  });
});

describe("ChatPane: full-screen sent-file viewer (#944)", () => {
  const sent = (uuid: string, filename: string, content = `body of ${filename}`) => ({
    role: "tool",
    uuid,
    content: "",
    toolCall: {
      toolName: "mcp__paddock__send_file",
      isError: false,
      output: JSON.stringify({
        paddockSendFile: 1,
        filename,
        kind: "text",
        source: "inline",
        content,
      }),
    },
  });
  const three = [
    { role: "user", content: "send me things", uuid: "u-1" },
    sent("f-a", "a.txt"),
    { role: "assistant", content: "and another", uuid: "a-1" },
    sent("f-b", "b.txt"),
    sent("f-c", "c.txt"),
  ];

  let scrolled: Element[];
  beforeEach(() => {
    scrolled = [];
    // jsdom has no layout, so no scrollIntoView; record which row was asked.
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
      scrolled.push(this);
    });
  });

  const dialog = () => screen.getByRole("dialog");
  const press = (key: string) => fireEvent.keyDown(document, { key });

  async function openOn(filename: string, history: unknown[] = three, opts = {}) {
    const loadHistory = vi.fn(async (_sid: string, limit?: number) =>
      typeof opts === "function" ? (opts as (l?: number) => unknown)(limit) : historyResult(history),
    );
    render(<ChatPane projectSlug="proj" initialSessionId="sess-1" loadHistory={loadHistory} />);
    fireEvent.click(await screen.findByRole("button", { name: `Maximize ${filename}` }));
    return loadHistory;
  }

  it("opens on the clicked file and steps through the chat's files with ←/→", async () => {
    await openOn("b.txt");
    expect(dialog()).toHaveAccessibleName("b.txt");
    expect(within(dialog()).getByText("2 / 3")).toBeInTheDocument();
    expect(within(dialog()).getByText("body of b.txt")).toBeInTheDocument();

    press("ArrowRight");
    expect(dialog()).toHaveAccessibleName("c.txt");
    expect(within(dialog()).getByText("3 / 3")).toBeInTheDocument();
    // At the end: → does nothing and the button says so.
    press("ArrowRight");
    expect(dialog()).toHaveAccessibleName("c.txt");
    expect(within(dialog()).getByRole("button", { name: "Next file" })).toBeDisabled();

    press("ArrowLeft");
    press("ArrowLeft");
    expect(dialog()).toHaveAccessibleName("a.txt");
    expect(within(dialog()).getByRole("button", { name: "Previous file" })).toBeDisabled();
  });

  it("scrolls the transcript to each file's row as it steps", async () => {
    await openOn("b.txt");
    // Opening doesn't scroll — you clicked the row, so it's already in view.
    expect(scrolled).toHaveLength(0);
    press("ArrowRight");
    expect(scrolled.at(-1)).toHaveAttribute("data-sent-file-turn", "f-c");
    press("ArrowLeft");
    press("ArrowLeft");
    expect(scrolled.at(-1)).toHaveAttribute("data-sent-file-turn", "f-a");
  });

  it("closes on Escape and ignores modified arrows", async () => {
    await openOn("b.txt");
    fireEvent.keyDown(document, { key: "ArrowRight", metaKey: true });
    expect(dialog()).toHaveAccessibleName("b.txt");
    press("Escape");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("clicking a sent image opens the same viewer, not the image's own lightbox", async () => {
    const img = (uuid: string, filename: string) => ({
      ...sent(uuid, filename),
      toolCall: {
        toolName: "mcp__paddock__send_file",
        isError: false,
        output: JSON.stringify({
          paddockSendFile: 1,
          filename,
          kind: "image",
          source: "file",
          attachmentId: `att-${uuid}`,
        }),
      },
    });
    const loadHistory = vi.fn().mockResolvedValue(
      historyResult([img("i-1", "one.png"), sent("f-x", "notes.txt"), img("i-2", "two.png")]),
    );
    render(<ChatPane projectSlug="proj" initialSessionId="sess-1" loadHistory={loadHistory} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open two.png full screen" }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(within(dialog()).getByText("3 / 3")).toBeInTheDocument();
    press("ArrowLeft");
    expect(dialog()).toHaveAccessibleName("notes.txt");
  });

  // --- the render cap (#914) --------------------------------------------------

  it("at the oldest loaded file, ← loads what the render cap withheld and keeps going", async () => {
    const older = [
      { role: "user", content: "long ago", uuid: "u-0" },
      sent("f-old", "old.txt"),
    ];
    const loadHistory = await openOn("a.txt", three, (limit?: number) =>
      limit === 0
        ? historyResult([...older, ...three])
        : historyResult(three, { total: 900, truncated: true }),
    );
    // It says the start of the list isn't the start of the chat…
    expect(within(dialog()).getByText(/Earlier messages aren’t loaded/)).toBeInTheDocument();
    expect(within(dialog()).getByRole("button", { name: "Previous file" })).toBeEnabled();

    press("ArrowLeft");
    // …fetches uncapped, then steps onto the older file…
    await waitFor(() => expect(dialog()).toHaveAccessibleName("old.txt"));
    expect(loadHistory).toHaveBeenCalledWith("sess-1", 0);
    expect(within(dialog()).getByText("1 / 4")).toBeInTheDocument();
    // …which is now a row in the transcript too, and the one scrolled to.
    expect(scrolled.at(-1)).toHaveAttribute("data-sent-file-turn", "f-old");
    expect(screen.queryByText(/earlier messages are not shown/)).not.toBeInTheDocument();
  });

  it("says so when the withheld messages held no earlier file", async () => {
    const older = [{ role: "user", content: "long ago", uuid: "u-0" }];
    await openOn("a.txt", three, (limit?: number) =>
      limit === 0
        ? historyResult([...older, ...three])
        : historyResult(three, { total: 900, truncated: true }),
    );
    press("ArrowLeft");
    await waitFor(() =>
      expect(within(dialog()).getByText("No earlier files in this chat")).toBeInTheDocument(),
    );
    expect(dialog()).toHaveAccessibleName("a.txt");
    expect(within(dialog()).getByRole("button", { name: "Previous file" })).toBeDisabled();
  });

  it("offers a retry when loading the withheld messages fails", async () => {
    let fail = true;
    await openOn("a.txt", three, (limit?: number) => {
      if (limit === 0 && fail) throw new Error("boom");
      return historyResult(three, { total: 900, truncated: true });
    });
    press("ArrowLeft");
    await waitFor(() =>
      expect(within(dialog()).getByText(/Couldn’t load earlier messages/)).toBeInTheDocument(),
    );
    fail = false;
    press("ArrowLeft");
    await waitFor(() =>
      expect(within(dialog()).getByText("No earlier files in this chat")).toBeInTheDocument(),
    );
  });
});

/**
 * The running-work bar's sub-agent rows. Before a sub-agent's first poll lands,
 * the bar falls back to "the chat is streaming". That fallback is for the
 * current turn's sub-agents only: a sub-agent launched by a completed call in an
 * EARLIER turn, whose poll never lands (no sidecar, a read error), used to read
 * as running — "starting…", first row — every time the chat streamed again.
 */
describe("ChatPane: sub-agents in the running-work bar", () => {
  const SID = "sess-bar";
  const meta = { sessionId: SID, jobId: "job-bar" };
  const rows = () => screen.queryAllByTestId("running-subagent-row");
  const task = (toolUseId: string, description: string, over: Record<string, unknown> = {}) => ({
    toolName: "Task",
    output: "",
    isError: false,
    subagentType: "general-purpose",
    description,
    toolUseId,
    hasSubagent: true,
    ...over,
  });
  /** History: one finished turn that launched sub-agent `old` (call completed). */
  const history = (over: Record<string, unknown> = {}): HistoryMessage[] => [
    { role: "user", content: "first", timestamp: "2026-06-21T10:00:00Z" },
    {
      role: "tool",
      content: "",
      timestamp: "2026-06-21T10:00:01Z",
      toolCall: task("toolu_old", "earlier work", over),
    },
    { role: "assistant", content: "done", timestamp: "2026-06-21T10:00:02Z" },
  ];
  const mount = async (h: HistoryMessage[]) => {
    const loadHistory = vi.fn().mockResolvedValue(historyResult(h));
    render(<ChatPane projectSlug="proj" initialSessionId={SID} loadHistory={loadHistory} />);
    await screen.findByText("done");
  };
  const sendNext = async () => {
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "second");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() => sub().handlers.onResponse?.("working", meta));
  };

  it("does not list an earlier turn's finished-launch sub-agent whose poll never lands", async () => {
    subagentMessages.mockRejectedValue(new Error("no sidecar"));
    await mount(history());
    await sendNext();
    expect(screen.getByRole("button", { name: /Stop/ })).toBeInTheDocument();
    expect(rows()).toHaveLength(0);
  });

  // The fake CLI's `[[SUBAGENT]]` shape: the poll lands, with no transcript.
  it("does not list an earlier turn's sub-agent whose poll finds no transcript", async () => {
    subagentMessages.mockResolvedValue([]);
    await mount(history());
    await waitFor(() => expect(subagentMessages).toHaveBeenCalled());
    await sendNext();
    expect(rows()).toHaveLength(0);
    expect(screen.queryByTitle("Sub-agent is running")).not.toBeInTheDocument();
  });

  it("lists a sub-agent launched in the current turn before its first poll lands", async () => {
    subagentMessages.mockRejectedValue(new Error("no sidecar yet"));
    await mount(history());
    await sendNext();
    // A background launch: the call completes at once, the sub-agent works on.
    act(() => sub().handlers.onToolCall?.(task("toolu_new", "current work"), meta));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0]).toHaveTextContent("current work");
  });

  it("lists an earlier turn's sub-agent its own poll says is running, idle or streaming", async () => {
    // A background sub-agent that outlived its turn (#429): its transcript grows.
    let n = 0;
    subagentMessages.mockImplementation(async () =>
      Array.from({ length: ++n }, (_, i) => ({
        role: "tool" as const,
        content: "",
        timestamp: new Date(1_800_000_000_000 + i * 1000).toISOString(),
        toolCall: { toolName: "Read", inputSummary: `STEP_${i}`, output: "", isError: false },
      })),
    );
    await mount(history());
    await waitFor(() => expect(rows()).toHaveLength(1));
    await sendNext();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toHaveTextContent("earlier work");
  });

  it("lists an earlier turn's sub-agent whose launch is still in flight", async () => {
    subagentMessages.mockRejectedValue(new Error("no sidecar yet"));
    await mount(history({ pending: true }));
    await sendNext();
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0]).toHaveTextContent("earlier work");
  });

  it("still shows a nested sub-agent's card as running while the chat streams", async () => {
    // Nested sub-agents are never bar candidates (the server strips sidechain
    // launches from the parent's list); their cards, inside the parent's steps,
    // keep the plain "chat is streaming" fallback.
    subagentMessages.mockResolvedValue([
      {
        role: "tool",
        content: "",
        timestamp: "2026-06-21T10:00:05Z",
        toolCall: task("toolu_nested", "nested work"),
      },
    ]);
    await mount(history({ subagentDurationMs: 1_000 }));
    await sendNext();
    act(() => sub().handlers.onToolCall?.(task("toolu_parent", "parent work"), meta));
    await waitFor(() => expect(rows()).toHaveLength(1));
    // The parent's card: the transcript's last sub-agent header (not the bar row).
    const cards = screen
      .getAllByRole("button", { name: /sub-agent/i })
      .filter((b) => !b.closest('[data-testid="running-work"]'));
    fireEvent.click(cards[cards.length - 1]);
    const steps = await screen.findByTestId("subagent-steps");
    const nested = await within(steps).findByRole("button", { name: /nested work/i });
    expect(within(nested).getByTitle("Sub-agent is running")).toBeInTheDocument();
  });
});

/**
 * A sub-agent inside a long tool call is silent, not finished.
 *
 * #1016 taught the bar that an earlier turn's sub-agent gone quiet for 12s is
 * not running. A `WebFetch`, a slow `Bash` or a nested `Agent` writes nothing to
 * its transcript for as long as it takes, so a working sub-agent tripped that
 * rule and left this path — and `RunningWork` only hides the registry's own row
 * for a sub-agent while this path is showing it. The barer twin took over: its
 * step count comes from `task_progress`, so a sub-agent five steps in advertised
 * "1 step" under a clock running past three minutes.
 */
describe("ChatPane: an earlier turn's sub-agent quiet inside a long tool call", () => {
  const SID = "sess-quiet";
  const meta = { sessionId: SID, jobId: "job-quiet" };
  const subagentRows = () => screen.queryAllByTestId("running-subagent-row");
  const taskRows = () => screen.queryAllByTestId("running-task-row");

  /** Five steps the sub-agent has already taken, per its own transcript. */
  const fiveSteps: HistoryMessage[] = Array.from({ length: 5 }, (_, i) => ({
    role: "tool" as const,
    content: "",
    timestamp: `2026-06-21T10:0${i}:00Z`,
    toolCall: { toolName: "Bash", output: "", isError: false, inputSummary: `step ${i + 1}` },
  }));

  /** One finished turn, which launched sub-agent `toolu_old`. */
  const history: HistoryMessage[] = [
    { role: "user", content: "first", timestamp: "2026-06-21T10:00:00Z" },
    {
      role: "tool",
      content: "",
      timestamp: "2026-06-21T10:00:01Z",
      toolCall: {
        toolName: "Task",
        output: "",
        isError: false,
        subagentType: "general-purpose",
        description: "research task",
        toolUseId: "toolu_old",
        hasSubagent: true,
      },
    },
    { role: "assistant", content: "done", timestamp: "2026-06-21T10:00:02Z" },
  ];

  /** The registry's row for the SAME sub-agent: still live, step count lagging. */
  const liveTask = {
    id: "task_1",
    type: "subagent",
    role: "subagent",
    description: "research task",
    agentType: "general-purpose",
    toolUseId: "toolu_old",
    toolUses: 1,
    startedAt: Date.now() - 217_000,
    stoppable: true,
  };

  /** Mount, poll once, then start a later turn with `tasks` in the registry. */
  const arrive = async (tasks: unknown[]) => {
    subagentMessages.mockResolvedValue(fiveSteps);
    const loadHistory = vi.fn().mockResolvedValue(historyResult(history));
    render(<ChatPane projectSlug="proj" initialSessionId={SID} loadHistory={loadHistory} />);
    await screen.findByText("done");
    await waitFor(() => expect(subagentMessages).toHaveBeenCalled());
    act(() => bgCb?.(tasks));
    await userEvent.type(screen.getByPlaceholderText(/Message Claude/i), "second");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    act(() => sub().handlers.onResponse?.("working", meta));
    await waitFor(() => expect(subagentRows()).toHaveLength(1));
  };

  /** A long tool call: the transcript does not grow for more than 12s. */
  const goQuiet = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS * 7);
    });
  };

  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it("keeps its row, and its real step count, while the registry says it is running", async () => {
    await arrive([liveTask]);
    expect(subagentRows()[0]).toHaveTextContent("5 steps");

    await goQuiet();

    // The row — and the count the transcript earned — survive the quiet spell,
    // and the registry's barer twin stays deduped away.
    expect(subagentRows()).toHaveLength(1);
    expect(subagentRows()[0]).toHaveTextContent("5 steps");
    expect(subagentRows()[0]).not.toHaveTextContent("1 step");
    expect(taskRows()).toHaveLength(0);
  });

  // The control: #1016's rule still fires when nothing contradicts the silence.
  it("still drops a quiet sub-agent the registry does not list as running", async () => {
    await arrive([]);

    await goQuiet();

    expect(subagentRows()).toHaveLength(0);
  });
});
