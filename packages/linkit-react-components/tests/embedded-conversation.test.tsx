import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type EventMessage = {
  id: string;
  conversation_id: string;
  sender_kind: "user" | "bot";
  sender_id: string;
  sender_name: string;
  sender_deleted: boolean;
  body: string;
  urgent: boolean;
  created_at: number;
  attachments: Array<never>;
  cursor: string;
};

const { linkit, messageListener } = vi.hoisted(() => {
  let listener: ((message: EventMessage) => void) | undefined;
  return {
    messageListener: {
      emit(message: EventMessage) {
        listener?.(message);
      },
      set(next: ((message: EventMessage) => void) | undefined) {
        listener = next;
      },
    },
    linkit: {
      getMe: vi.fn(),
      getConversation: vi.fn(),
      listMessages: vi.fn(),
      sendMessage: vi.fn(),
      markConversationRead: vi.fn(),
      upload: vi.fn(),
      downloadAttachment: vi.fn(),
      subscribeToConversationMessages: vi.fn(
        (_id: string, next: ((message: EventMessage) => void) | undefined) => {
          messageListener.set(next);
          return () => messageListener.set(undefined);
        },
      ),
    },
  };
});

vi.mock("../src/linkit-provider.js", () => ({ useLinkit: () => linkit }));

import { LinkitEmbeddedConversation } from "../src/embedded-conversation.js";

const firstMessage = {
  id: "message-1",
  conversation_id: "conversation-1",
  sender_kind: "user" as const,
  sender_id: "alice-id",
  sender_name: "alice",
  sender_deleted: false,
  body: "Hello from Alice",
  urgent: false,
  created_at: 1,
  attachments: [],
  cursor: "1:1",
};

beforeEach(() => {
  vi.clearAllMocks();
  linkit.getMe.mockResolvedValue({ id: "viewer-id", root: false });
  linkit.getConversation.mockResolvedValue({
    id: "conversation-1",
    kind: "group",
    title: "Research",
  });
  linkit.listMessages.mockResolvedValue({
    messages: [firstMessage],
    older_cursor: "0:1",
  });
  linkit.sendMessage.mockResolvedValue({
    ...firstMessage,
    id: "message-2",
    sender_id: "viewer-id",
    sender_name: "viewer",
    body: "A reply",
    cursor: "2:2",
  });
  linkit.markConversationRead.mockResolvedValue(undefined);
  linkit.downloadAttachment.mockResolvedValue(new Blob(["attachment"]));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("LinkitEmbeddedConversation", () => {
  it("loads an authorized conversation, sends a message, and shows real-time member messages", async () => {
    render(<LinkitEmbeddedConversation conversationId="conversation-1" />);

    expect(await screen.findByText("Hello from Alice")).toBeInTheDocument();
    expect(screen.getByText("Research")).toBeInTheDocument();
    expect(linkit.getConversation).toHaveBeenCalledWith("conversation-1");
    expect(linkit.markConversationRead).toHaveBeenCalledWith("conversation-1");

    fireEvent.change(screen.getByPlaceholderText("Write a message…"), {
      target: { value: "A reply" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() =>
      expect(linkit.sendMessage).toHaveBeenCalledWith("conversation-1", {
        body: "A reply",
        attachmentIds: [],
        urgent: false,
      }),
    );
    expect(await screen.findByText("A reply")).toBeInTheDocument();

    messageListener.emit({
      ...firstMessage,
      id: "message-3",
      body: "A real-time update",
      cursor: "3:3",
    });
    expect(await screen.findByText("A real-time update")).toBeInTheDocument();
  });

  it("uses localized unavailable copy when the current user is not a conversation member", async () => {
    linkit.getConversation.mockRejectedValue(
      new Error("conversation not found"),
    );
    render(
      <LinkitEmbeddedConversation conversationId="forbidden" lang="zh-CN" />,
    );

    expect(await screen.findByText("无法访问此聊天。")).toBeInTheDocument();
    expect(screen.getByText("conversation not found")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() =>
      expect(linkit.getConversation).toHaveBeenCalledTimes(2),
    );
  });

  it("renders mention tokens as mention text and leaves unresolved tokens alone", async () => {
    const mentionId = "550e8400-e29b-41d4-a716-446655440004";
    linkit.listMessages.mockResolvedValue({
      messages: [
        {
          ...firstMessage,
          body: `ping <@${mentionId}>`,
          mentions: [{ user_id: mentionId, username: "bob" }],
        },
        {
          ...firstMessage,
          id: "message-legacy",
          sender_id: "bob-id",
          body: "old <@unknown> text",
          cursor: "2:2",
        },
      ],
      older_cursor: "0:1",
    });
    render(<LinkitEmbeddedConversation conversationId="conversation-1" />);

    const mention = await screen.findByText("@bob");
    expect(mention).toHaveClass("linkit-embedded-conversation__mention");
    expect(await screen.findByText("old <@unknown> text")).toBeInTheDocument();
  });

  it("uploads a selected attachment before sending its message", async () => {
    const attachment = {
      id: "attachment-1",
      file_name: "notes.txt",
      media_type: "text/plain",
      byte_size: 5,
      created_at: 1,
    };
    linkit.upload.mockResolvedValue(attachment);
    render(<LinkitEmbeddedConversation conversationId="conversation-1" />);
    await screen.findByText("Hello from Alice");

    const input = document.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    fireEvent.change(input, {
      target: {
        files: [new File(["notes"], "notes.txt", { type: "text/plain" })],
      },
    });
    expect(await screen.findByText("notes.txt")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(linkit.sendMessage).toHaveBeenCalledWith("conversation-1", {
        body: "",
        attachmentIds: ["attachment-1"],
        urgent: false,
      }),
    );
  });

  it("does not download non-image attachments on conversation open and downloads on click", async () => {
    const createObjectURL = vi.fn(() => "blob:mock-report");
    const revokeObjectURL = vi.fn();
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    try {
      const pdfAttachment = {
        id: "attachment-pdf",
        file_name: "report.pdf",
        media_type: "application/pdf",
        byte_size: 4096,
        created_at: 1,
      };
      linkit.listMessages.mockResolvedValue({
        messages: [
          {
            ...firstMessage,
            attachments: [pdfAttachment],
          },
        ],
        older_cursor: "0:1",
      });

      const { unmount } = render(
        <LinkitEmbeddedConversation conversationId="conversation-1" />,
      );

      const button = await screen.findByRole("button", {
        name: "Download attachment: report.pdf",
      });
      expect(linkit.downloadAttachment).not.toHaveBeenCalled();

      fireEvent.click(button);
      await waitFor(() =>
        expect(linkit.downloadAttachment).toHaveBeenCalledWith(
          "attachment-pdf",
        ),
      );
      await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(1));
      expect(createObjectURL).toHaveBeenCalledTimes(1);

      // Clicking again reuses the cached blob URL without hitting the network again.
      fireEvent.click(button);
      expect(linkit.downloadAttachment).toHaveBeenCalledTimes(1);
      expect(anchorClick).toHaveBeenCalledTimes(2);

      unmount();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-report");
    } finally {
      anchorClick.mockRestore();
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });

  it("allows retrying a failed attachment download on click", async () => {
    const createObjectURL = vi.fn(() => "blob:mock-retry");
    const revokeObjectURL = vi.fn();
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    try {
      linkit.listMessages.mockResolvedValue({
        messages: [
          {
            ...firstMessage,
            attachments: [
              {
                id: "attachment-zip",
                file_name: "archive.zip",
                media_type: "application/zip",
                byte_size: 2048,
                created_at: 1,
              },
            ],
          },
        ],
        older_cursor: "0:1",
      });
      linkit.downloadAttachment
        .mockRejectedValueOnce(new Error("network error"))
        .mockResolvedValueOnce(new Blob(["zip"]));

      const { unmount } = render(
        <LinkitEmbeddedConversation conversationId="conversation-1" />,
      );

      const button = await screen.findByRole("button", {
        name: "Download attachment: archive.zip",
      });
      expect(linkit.downloadAttachment).not.toHaveBeenCalled();

      fireEvent.click(button);
      await waitFor(() =>
        expect(button).toHaveAttribute("data-failed", "true"),
      );
      expect(anchorClick).not.toHaveBeenCalled();

      fireEvent.click(button);
      await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(1));
      expect(linkit.downloadAttachment).toHaveBeenCalledTimes(2);
      expect(button).not.toHaveAttribute("data-failed");

      unmount();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-retry");
    } finally {
      anchorClick.mockRestore();
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });
});

it("renders an authorized direct conversation by its counterpart identity", async () => {
  linkit.getConversation.mockResolvedValue({
    id: "conversation-1",
    kind: "direct",
    counterpart_name: "bob",
  });
  render(<LinkitEmbeddedConversation conversationId="conversation-1" />);

  expect(await screen.findByText("bob")).toBeInTheDocument();
  expect(screen.getAllByLabelText("bob")).toHaveLength(2);
});
