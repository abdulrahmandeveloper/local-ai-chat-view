import * as assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebviewView } from "vscode";
import { AttachmentWorkflow } from "../chat/host/attachments/AttachmentWorkflow";
import { SessionStore } from "../chat/host/sessions/SessionStore";
import type { ChatSession } from "../chat/host/types/execution.types";
import { DEFAULT_CHAT_PREFERENCES } from "../chat/shared/constants/preferences.constants";
import type { ExtensionResponse } from "../chat/shared/protocol/types/response.types";

suite("Attachment workflow", () => {
  test("routes dropped images, validates preview ownership, and removes pending attachments", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-ai-attachment-workflow-"));
    try {
      const store = new SessionStore(root);
      await store.initialize();
      const session: ChatSession = {
        schemaVersion: 1, revision: 0, id: "a".repeat(32), title: "Conversation",
        createdAt: 1, updatedAt: 1, titleIsCustom: false,
        preferences: { ...DEFAULT_CHAT_PREFERENCES },
        chatConversation: [], agentConversation: [], pendingAttachments: [],
        executionStatus: "idle", readOnly: false,
      };
      let current = session;
      const responses: ExtensionResponse[] = [];
      const workflow = new AttachmentWorkflow({
        storage: { store, ready: true, changing: false, storageUnavailableMessage: () => "" },
        getSession: () => current,
        save: async () => {},
        hasActiveRequests: () => false,
        getWorkspace: () => undefined,
        setWorkspace: () => {},
        selectTrustedWorkspace: async () => assert.fail("Unexpected workspace picker"),
        post: async (_view, response) => {
          responses.push(response);
          return true;
        },
        postState: async () => {},
        errorMessage: (error) => error instanceof Error ? error.message : String(error),
      });
      const view = {} as WebviewView;
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jg5kAAAAASUVORK5CYII=";
      await workflow.handle(view, {
        type: "attachDroppedFiles",
        files: [{ name: "pixel.png", mediaType: "image/png", dataBase64: png }],
      });
      const reference = session.pendingAttachments?.[0];
      assert.ok(reference);
      const preview = { type: "loadAttachmentPreview", attachmentId: reference.id } as const;
      await workflow.handle(view, preview);
      assert.deepEqual(responses.at(-1), {
        type: "attachmentPreview", attachmentId: reference.id, dataUri: `data:image/png;base64,${png}`,
      });

      current = { ...session, id: "b".repeat(32), pendingAttachments: [] };
      await workflow.handle(view, preview);
      assert.deepEqual(responses.at(-1), {
        type: "attachmentError", message: "The requested image is not part of this session.",
      });

      current = session;
      await workflow.handle(view, { type: "removePendingAttachment", attachmentId: reference.id });
      assert.deepEqual(session.pendingAttachments, []);
      await assert.rejects(store.attachmentStore.read(session.id, reference));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
