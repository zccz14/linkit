import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";

const auth = {
  isAuthenticated: true,
  sdk: { session: { getState: () => ({ accessToken: "access", expiresAt: "2999-01-01T00:00:00.000Z" }), refresh: async () => ({ accessToken: "fresh" }) } },
};

vi.mock("auth-mini-react-components", () => ({
  useAuthMini: () => auth,
}));

import { LinkitProvider, LinkitUserInfo, useLinkitUserNotes } from "../src/index.js";

const alice = {
  user_id: "550e8400-e29b-41d4-a716-446655440000",
  username: "alice",
  intro: "Research first",
  avatar_url: "https://images.example.test/alice.webp",
};
const aliceNote = {
  user_id: alice.user_id,
  name: "Fund investor",
  updated_at: 1,
};

function json(value: unknown) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function eventStreamResponse() {
  return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function providerRequest(url: string) {
  if (url.endsWith("/api/unread-count")) return Promise.resolve(json({ total: 0 }));
  if (url.endsWith("/api/events")) return Promise.resolve(eventStreamResponse());
  return undefined;
}

function batchRequestCount(
  fetchMock: MockInstance<(input: URL | RequestInfo, init?: RequestInit) => Promise<Response>>,
) {
  return fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/batch")).length;
}

function batchFetch(profiles: unknown[], notes: unknown[] = []) {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    const provider = providerRequest(url);
    if (provider) return provider;
    if (url.endsWith("/api/public/profiles/batch")) return Promise.resolve(json(profiles));
    if (url.endsWith("/api/user-notes/batch")) return Promise.resolve(json(notes));
    throw new Error(`Unexpected Linkit request: ${url}`);
  });
}

function renderInfo(props: { lang?: string; userId?: string; compact?: boolean } = {}) {
  return render(
    <LinkitProvider lang={props.lang} linkitBaseUrl="https://linkit.example.test">
      <LinkitUserInfo compact={props.compact} userId={props.userId ?? alice.user_id} />
    </LinkitProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  auth.isAuthenticated = true;
});

describe("LinkitUserInfo", () => {
  it("renders the Provider-cached profile and complete user ID inline with an accessible popup", async () => {
    batchFetch([alice]);
    renderInfo();
    const trigger = await screen.findByRole("button", { name: /user information: alice/i });
    expect(trigger).toHaveTextContent("alice");
    expect(trigger).toHaveTextContent(alice.user_id);
    fireEvent.click(trigger);
    expect(await screen.findByText("Research first")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Message" })).toBeInTheDocument();
  });

  it("uses the Provider locale and internal unknown-user copy when no profile exists", async () => {
    batchFetch([]);
    renderInfo({ lang: "zh" });
    const trigger = await screen.findByRole("button", { name: /用户资料: 未知用户/ });
    expect(trigger.querySelector("svg")).not.toBeNull();
    fireEvent.click(trigger);
    expect(await screen.findByText("该用户的 Linkit 资料不可用。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "私信" })).toBeDisabled();
  });

  it("batches distinct user IDs and deduplicates repeated IDs before requesting profiles", async () => {
    const bob = { ...alice, user_id: "660e8400-e29b-41d4-a716-446655440000", username: "bob" };
    const fetchMock = batchFetch([alice, bob]);
    render(
      <LinkitProvider linkitBaseUrl="https://linkit.example.test">
        <LinkitUserInfo userId={alice.user_id} />
        <LinkitUserInfo compact userId={bob.user_id} />
        <LinkitUserInfo compact userId={alice.user_id} />
      </LinkitProvider>,
    );
    await screen.findByRole("button", { name: /user information: bob/i });
    expect(batchRequestCount(fetchMock)).toBe(2);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://linkit.example.test/api/public/profiles/batch",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ user_ids: [alice.user_id, bob.user_id] }),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "https://linkit.example.test/api/user-notes/batch",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ user_ids: [alice.user_id, bob.user_id] }),
      }),
    );
  });

  it("does not issue a second request for an ID while its batch is in flight", async () => {
    let resolveBatch: (response: Response) => void = () => undefined;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      const provider = providerRequest(url);
      if (provider) return provider;
      if (url.endsWith("/api/public/profiles/batch"))
        return new Promise((resolve) => { resolveBatch = resolve; });
      return Promise.resolve(json([]));
    });
    const subject = (duplicate = false) => <LinkitProvider linkitBaseUrl="https://linkit.example.test">
      <LinkitUserInfo userId={alice.user_id} />
      {duplicate ? <LinkitUserInfo compact userId={alice.user_id} /> : null}
    </LinkitProvider>;
    const rendered = render(subject());
    await waitFor(() => expect(batchRequestCount(fetchMock)).toBe(2));
    rendered.rerender(subject(true));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(batchRequestCount(fetchMock)).toBe(2);
    resolveBatch(json([alice]));
    expect((await screen.findAllByRole("button", { name: /user information: alice/i })).length).toBe(2);
  });

  it("always opens a Linkit direct conversation without putting an access token in the URL", async () => {
    const opened = { opener: {} as Window | null, location: { replace: vi.fn() }, close: vi.fn() } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(opened);
    vi.spyOn(globalThis, "fetch")
      .mockImplementation((input) => {
        const url = String(input);
        const provider = providerRequest(url);
        if (provider) return provider;
        if (url.endsWith("/api/public/profiles/batch")) return Promise.resolve(json([alice]));
        if (url.endsWith("/api/user-notes/batch")) return Promise.resolve(json([]));
        if (url.endsWith("/api/me")) return Promise.resolve(json({ id: "viewer", root: false, profile: null }));
        if (url.endsWith(`/api/conversations/direct/${alice.user_id}`)) return Promise.resolve(json({ id: "conversation-1", kind: "direct" }));
        throw new Error(`Unexpected Linkit request: ${url}`);
      });
    renderInfo();
    fireEvent.click(await screen.findByRole("button", { name: /user information: alice/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Message" }));
    await waitFor(() => expect(opened.location.replace).toHaveBeenCalledWith("https://linkit.example.test/#/conversations/conversation-1"));
  });

  it("opens a direct conversation with yourself and closes the provisional window on error", async () => {
    const opened = { opener: {} as Window | null, location: { replace: vi.fn() }, close: vi.fn() } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(opened);
    let failDirect = false;
    vi.spyOn(globalThis, "fetch")
      .mockImplementation((input) => {
        const url = String(input);
        const provider = providerRequest(url);
        if (provider) return provider;
        if (url.endsWith("/api/public/profiles/batch")) return Promise.resolve(json([alice]));
        if (url.endsWith("/api/user-notes/batch")) return Promise.resolve(json([]));
        if (url.endsWith(`/api/conversations/direct/${alice.user_id}`)) {
          if (failDirect) return Promise.resolve(new Response(JSON.stringify({ error: { message: "Unable to open direct message." } }), { status: 500, headers: { "Content-Type": "application/json" } }));
          return Promise.resolve(json({ id: "self-conversation", kind: "direct" }));
        }
        throw new Error(`Unexpected Linkit request: ${url}`);
      });
    renderInfo();
    fireEvent.click(await screen.findByRole("button", { name: /user information: alice/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Message" }));
    await waitFor(() => expect(opened.location.replace).toHaveBeenCalledWith("https://linkit.example.test/#/conversations/self-conversation"));

    failDirect = true;
    fireEvent.click(await screen.findByRole("button", { name: "Message" }));
    expect(await screen.findByText("Unable to open direct message.")).toBeInTheDocument();
    expect(opened.close).toHaveBeenCalled();
  });

  it("edits a private note inline and saves with Enter or blur", async () => {
    const userId = "770e8400-e29b-41d4-a716-446655440000";
    const saved = { user_id: userId, name: "New fund investor", updated_at: 2 };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      const provider = providerRequest(url);
      if (provider) return provider;
      if (url.endsWith("/api/public/profiles/batch")) return Promise.resolve(json([]));
      if (url.endsWith("/api/user-notes/batch")) return Promise.resolve(json([{ ...aliceNote, user_id: userId }]));
      if (url.endsWith(`/api/user-notes/${userId}`) && init?.method === "PUT") return Promise.resolve(json(saved));
      if (url.endsWith(`/api/user-notes/${userId}`) && init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
      throw new Error(`Unexpected Linkit request: ${url}`);
    });
    renderInfo({ userId });
    const trigger = await screen.findByRole("button", { name: /user information: Fund investor/i });
    fireEvent.click(trigger);
    expect(await screen.findByText("This user's Linkit profile is unavailable.")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Edit private note" }));
    const noteInput = screen.getByLabelText("Private note");
    expect(noteInput).toHaveValue("Fund investor");

    fireEvent.change(noteInput, { target: { value: "New fund investor" } });
    fireEvent.submit(noteInput.closest("form")!);
    await screen.findByRole("button", { name: /user information: New fund investor/i });
    expect(fetchMock).toHaveBeenCalledWith(
      `https://linkit.example.test/api/user-notes/${userId}`,
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ name: "New fund investor" }) }),
    );

    fireEvent.click(await screen.findByRole("button", { name: "Edit private note" }));
    const emptyNoteInput = screen.getByLabelText("Private note");
    fireEvent.change(emptyNoteInput, { target: { value: "" } });
    fireEvent.blur(emptyNoteInput);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      `https://linkit.example.test/api/user-notes/${userId}`,
      expect.objectContaining({ method: "DELETE" }),
    ));
    await screen.findByRole("button", { name: /user information: Unknown user/i });
  });

  it("cancels an inline note edit without saving", async () => {
    const fetchMock = batchFetch([alice], [aliceNote]);
    renderInfo();
    fireEvent.click(await screen.findByRole("button", { name: /user information: Fund investor/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit private note" }));
    const noteInput = screen.getByLabelText("Private note");
    fireEvent.change(noteInput, { target: { value: "Discarded" } });
    fireEvent.blur(noteInput);
    fireEvent.click(screen.getByRole("button", { name: "Cancel note editing" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getAllByText("Fund investor").length).toBeGreaterThan(0);
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining(`/api/user-notes/${alice.user_id}`),
      expect.objectContaining({ method: "PUT" }),
    );
  });
});

describe("useLinkitUserNotes", () => {
  it("shares the private-note batch with consumer hooks", async () => {
    const bobId = "660e8400-e29b-41d4-a716-446655440077";
    const fetchMock = batchFetch([], [aliceNote]);

    function NotesConsumer() {
      const notes = useLinkitUserNotes([alice.user_id, bobId]);
      return (
        <span data-testid="notes">
          {Array.from(notes.entries())
            .map(([userId, note]) => `${userId}:${note?.name ?? "none"}`)
            .join("|")}
        </span>
      );
    }

    render(
      <LinkitProvider linkitBaseUrl="https://linkit.example.test">
        <NotesConsumer />
      </LinkitProvider>,
    );

    expect(
      await screen.findByText(`${alice.user_id}:Fund investor|${bobId}:none`),
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://linkit.example.test/api/user-notes/batch",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ user_ids: [alice.user_id, bobId] }),
      }),
    );
  });
});
