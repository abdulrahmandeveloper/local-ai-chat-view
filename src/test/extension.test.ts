import * as assert from "assert";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { AgentService } from "../agent/AgentService";
import { selectAgentContext, selectChatContext } from "../agent/contextBudget";
import { ToolRegistry } from "../agent/ToolRegistry";
import {
  AttachmentService,
  serializeAttachmentContext,
} from "../attachments/AttachmentService";
import { AttachmentStore } from "../attachments/AttachmentStore";
import { MAX_ATTACHMENT_BYTES } from "../attachments/constants/limits.constants";
import { ModelCapabilityService } from "../attachments/ModelCapabilityService";
import type { ToolCall } from "../agent/types/agent.types";
import type { AttachmentReference } from "../attachments/types/attachment.types";
import type { AgentPayload } from "../chat/shared/protocol/types/request.types";
import type { PersistedSession } from "../chat/shared/types/session.types";
import type { ChatPayload } from "../integrations/ollama/types/payload.types";
import { ChatViewProvider } from "../chat/host/ChatViewProvider";
import { SessionStore } from "../chat/host/sessions/SessionStore";
import {
  canonicalizeExistingStorageDirectory,
  resolveSessionStorageLocation,
} from "../chat/host/utilities/sessionStorageLocation";
import {
  createSessionStorageDraft,
  sessionStorageDraftNeedsApply,
  synchronizeSessionStorageDraft,
  updateSessionStorageMode,
  updateSessionStoragePath,
} from "../chat/webview/state/sessionStorageDraft";
import { OllamaService } from "../integrations/ollama/OllamaService";
import { WorkspaceService } from "../workspace/WorkspaceService";

async function createTemporaryWorkspace(): Promise<{
  root: string;
  folder: vscode.WorkspaceFolder;
  service: WorkspaceService;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-agent-"));
  const folder: vscode.WorkspaceFolder = {
    uri: vscode.Uri.file(root),
    name: "Agent test workspace",
    index: 0,
  };
  return { root, folder, service: new WorkspaceService(folder) };
}

function ollamaStream(...chunks: unknown[]): Response {
  return new Response(`${chunks.map((chunk) => JSON.stringify(chunk)).join("\n")}\n`, {
    status: 200,
    headers: { "Content-Type": "application/x-ndjson" },
  });
}

function toolCall(name: string, args: Record<string, unknown>): ToolCall {
  return { function: { name, arguments: args } };
}

function agentPayload(messages: AgentPayload["messages"] = []): AgentPayload {
  return {
    model: "test-model",
    messages: [...messages, { role: "user", content: "Inspect this workspace" }],
    stream: true,
    options: { num_ctx: 4096 },
    maxIterations: 8,
  };
}

function createMockView(
  rejectMessage: (message: unknown) => boolean = () => false,
): {
  view: vscode.WebviewView;
  messages: unknown[];
  send(message: unknown): void;
  dispose(): void;
  setVisible(visible: boolean): void;
} {
  let receiveMessage: ((message: unknown) => void) | undefined;
  let disposeView: (() => void) | undefined;
  let changeVisibility: (() => void) | undefined;
  const messages: unknown[] = [];
  const webview = {
    cspSource: "vscode-webview:",
    html: "",
    options: {},
    asWebviewUri: (uri: vscode.Uri) => uri,
    onDidReceiveMessage: (listener: (message: unknown) => void) => {
      receiveMessage = listener;
      return { dispose: () => undefined };
    },
    postMessage: async (message: unknown) => {
      messages.push(message);
      return !rejectMessage(message);
    },
  };
  const mutableView = {
    webview,
    visible: true,
    onDidDispose: (listener: () => void) => {
      disposeView = listener;
      return { dispose: () => undefined };
    },
    onDidChangeVisibility: (listener: () => void) => {
      changeVisibility = listener;
      return { dispose: () => undefined };
    },
  };
  return {
    view: mutableView as unknown as vscode.WebviewView,
    messages,
    send: (message) => receiveMessage?.(message),
    dispose: () => disposeView?.(),
    setVisible: (visible) => {
      mutableView.visible = visible;
      changeVisibility?.();
    },
  };
}

async function createTestProvider(
  storagePath?: string,
  configuredStoragePath = "",
): Promise<{
  provider: ChatViewProvider;
  storagePath: string;
}> {
  const resolvedStoragePath =
    storagePath ?? await mkdtemp(path.join(os.tmpdir(), "local-ai-session-provider-"));
  const provider = new ChatViewProvider(
    vscode.Uri.file(path.resolve(__dirname, "../..")),
    vscode.Uri.file(resolvedStoragePath),
    configuredStoragePath,
  );
  await provider.initialize();
  return { provider, storagePath: resolvedStoragePath };
}

async function waitFor(
  predicate: () => boolean,
  failureMessage: string,
): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), failureMessage);
}

function isMessageType(message: unknown, type: string): boolean {
  return (
    typeof message === "object" &&
    message !== null &&
    "type" in message &&
    message.type === type
  );
}

function storedSession(id: string, title: string): PersistedSession {
  return {
    schemaVersion: 1,
    revision: 0,
    id,
    title,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    titleIsCustom: true,
    preferences: {
      mode: "chat",
      systemPrompt: "",
      numCtx: 4096,
      historyEnabled: true,
      maxIterations: 8,
    },
    chatConversation: [{ role: "user", content: `Transcript for ${title}` }],
    agentConversation: [],
    executionStatus: "completed",
  };
}

suite("Extension Test Suite", function () {
  this.timeout(15000);
  vscode.window.showInformationMessage("Start all tests.");

  test("chat payload contains only explicit conversation context", () => {
    const service = new OllamaService();
    const payload = service.createChatPayload(
      "qwen3-coder:30b",
      [{ role: "user", content: "Hi" }],
      { numCtx: 4096 },
    );
    assert.deepStrictEqual(payload, {
      model: "qwen3-coder:30b",
      messages: [{ role: "user", content: "Hi" }],
      stream: true,
      options: { num_ctx: 4096 },
    });
  });

  test("attachment storage verifies session ownership and content integrity", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-attachments-"));
    const store = new AttachmentStore(root);
    const sessionId = "a".repeat(32);
    const data = Buffer.from("explicit local context");
    try {
      const reference = await store.save(sessionId, {
        kind: "file",
        name: "notes.txt",
        mediaType: "text/plain",
        estimatedContextCostTokens: 40,
      }, data);
      assert.deepStrictEqual(await store.read(sessionId, reference), data);
      await assert.rejects(
        store.read("b".repeat(32), reference),
        /invalid for this session/i,
      );
      await assert.rejects(
        store.read(sessionId, { ...reference, contentHash: "0".repeat(64) }),
        /metadata does not match/i,
      );

      const copyRoot = path.join(root, "copy");
      const copy = new AttachmentStore(copyRoot);
      assert.strictEqual(await store.copySessionTo(copy, sessionId, [reference]), true);
      assert.deepStrictEqual(await copy.read(sessionId, reference), data);
      await copy.removeSession(sessionId);
      await assert.rejects(copy.read(sessionId, reference), /unavailable/i);
      await writeFile(
        path.join(root, "attachments", sessionId, `${reference.id}.bin`),
        Buffer.alloc(MAX_ATTACHMENT_BYTES + 1),
      );
      await assert.rejects(
        store.read(sessionId, reference),
        /exceeds its size limit/i,
      );

      const outside = path.join(root, "outside");
      const linkedRoot = path.join(root, "linked-root");
      await mkdir(outside);
      await mkdir(linkedRoot);
      await symlink(outside, path.join(linkedRoot, "attachments"));
      await assert.rejects(
        new AttachmentStore(linkedRoot).save(sessionId, {
          kind: "file",
          name: "blocked.txt",
          mediaType: "text/plain",
          estimatedContextCostTokens: 1,
        }, Buffer.from("blocked")),
        /symbolic links/i,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("attachment snapshots validate text and image bytes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-attachment-service-"));
    const sessionId = "c".repeat(32);
    const store = new AttachmentStore(root);
    const service = new AttachmentService(store);
    try {
      const text = await service.attachDroppedFile(sessionId, {
        name: "sample.ts",
        mediaType: "text/plain",
        dataBase64: Buffer.from("const answer = 42;").toString("base64"),
      });
      assert.strictEqual(text.kind, "file");
      assert.strictEqual(await service.readText(sessionId, text), "const answer = 42;");

      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jg5kAAAAASUVORK5CYII=";
      const image = await service.attachDroppedFile(sessionId, {
        name: "pixel.png",
        mediaType: "image/png",
        dataBase64: png,
      });
      assert.strictEqual(image.kind, "image");
      assert.strictEqual(image.mediaType, "image/png");
      assert.ok((await service.readImage(sessionId, image)).byteLength > 0);

      await assert.rejects(
        service.attachDroppedFile(sessionId, {
          name: "opaque.bin",
          mediaType: "application/octet-stream",
          dataBase64: Buffer.from([0xff, 0x00]).toString("base64"),
        }),
        /binary or is not valid UTF-8/i,
      );

      const sourceRoot = path.join(root, "source");
      const credentialDirectory = path.join(sourceRoot, ".config", "gh");
      await mkdir(credentialDirectory, { recursive: true });
      await writeFile(path.join(credentialDirectory, "hosts.yml"), "token: secret");
      await writeFile(path.join(sourceRoot, ".config", "settings.json"), "{}");
      const folder = await service.attachLocalFolder(
        sessionId,
        vscode.Uri.file(path.join(sourceRoot, ".config")),
      );
      const folderText = await service.readText(sessionId, folder);
      assert.match(folderText, /settings\.json/);
      assert.doesNotMatch(folderText, /gh|hosts\.yml/);
      await assert.rejects(
        service.attachLocalFile(
          sessionId,
          vscode.Uri.file(path.join(credentialDirectory, "hosts.yml")),
        ),
        /sensitive paths/i,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("editor attachments match the selected VS Code source and workspace metadata", async () => {
    const workspace = vscode.workspace.workspaceFolders?.find(
      (folder) => folder.uri.scheme === "file",
    );
    assert.ok(workspace, "The extension test host must open a local workspace.");
    const sourceDirectory = await mkdtemp(
      path.join(workspace.uri.fsPath, ".local-ai-editor-selection-"),
    );
    const storageRoot = await mkdtemp(path.join(os.tmpdir(), "local-ai-editor-store-"));
    const sessionId = "9".repeat(32);
    const service = new AttachmentService(new AttachmentStore(storageRoot));
    const source = [
      "const before = 1;",
      "const selected = 2;",
      "const after = 3;",
      "",
    ].join("\n");
    const filePath = path.join(sourceDirectory, "App.tsx");
    try {
      await writeFile(filePath, source);
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      const selection = new vscode.Selection(
        new vscode.Position(1, 0),
        new vscode.Position(2, 0),
      );
      const selectedReference = await service.attachEditor(sessionId, document, selection);
      assert.strictEqual(selectedReference.kind, "selection");
      assert.strictEqual(
        selectedReference.workspaceRelativePath,
        path.relative(workspace.uri.fsPath, filePath).split(path.sep).join("/"),
      );
      assert.strictEqual(selectedReference.startLine, 2);
      assert.strictEqual(selectedReference.endLine, 2);
      assert.strictEqual(
        await service.readText(sessionId, selectedReference),
        document.getText(selection),
      );
      assert.strictEqual(await service.readText(sessionId, selectedReference), "const selected = 2;\n");

      const documentReference = await service.attachEditor(sessionId, document);
      assert.strictEqual(documentReference.kind, "editor");
      assert.strictEqual(documentReference.workspaceRelativePath, selectedReference.workspaceRelativePath);
      assert.strictEqual(documentReference.startLine, undefined);
      assert.strictEqual(documentReference.endLine, undefined);
      assert.strictEqual(await service.readText(sessionId, documentReference), source);
    } finally {
      await rm(sourceDirectory, { recursive: true, force: true });
      await rm(storageRoot, { recursive: true, force: true });
    }
  });

  test("attachment serialization separates the request and identifies each context type", () => {
    let nextId = 1;
    const reference = (
      kind: AttachmentReference["kind"],
      name: string,
      extra: Partial<AttachmentReference> = {},
    ): AttachmentReference => {
      const id = (nextId++).toString(16).padStart(32, "0");
      return {
        id,
        kind,
        name,
        mediaType: kind === "image" ? "image/png" : "text/plain",
        sizeBytes: 1,
        contentHash: "0".repeat(64),
        storageRef: `attachments/${"a".repeat(32)}/${id}.bin`,
        createdAt: 1,
        estimatedContextCostTokens: 0,
        ...extra,
      };
    };
    const selectedCode = reference("selection", "App.tsx", {
      workspaceRelativePath: "src/App.tsx",
      startLine: 12,
      endLine: 14,
    });
    const serialized = serializeAttachmentContext("Explain the selected code.", [
      { reference: selectedCode, text: "const selected = true;" },
      {
        reference: reference("editor", "App.tsx", {
          workspaceRelativePath: "src/App.tsx",
        }),
        text: "complete source",
      },
      { reference: reference("file", "notes.txt"), text: "file source" },
      { reference: reference("folder", "src"), text: "App.tsx\nindex.ts" },
      { reference: reference("text", "Clipboard text"), text: "pasted source" },
      { reference: reference("image", "diagram.png") },
    ]);

    assert.match(
      serialized,
      /^\[user request\]\nExplain the selected code\.\n\[\/user request\]\n\[attached reference context\]/,
    );
    assert.match(
      serialized,
      /\[attachment type=editor-selection name="App\.tsx" path="src\/App\.tsx" lines=12-14\]/,
    );
    assert.match(serialized, /\[attachment type=complete-editor-document/);
    assert.match(serialized, /\[attachment type=file/);
    assert.match(serialized, /\[attachment type=folder-structure/);
    assert.match(serialized, /\[attachment type=pasted-text/);
    assert.match(serialized, /\[attachment type=image name="diagram\.png"\]/);
    assert.match(serialized, /\[image data supplied separately\]/);
    assert.strictEqual(serialized.split("const selected = true;").length - 1, 1);
    assert.ok(serialized.endsWith("[/attached reference context]"));
  });

  test("Ollama model capabilities are cached and invalidated by model identity", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async (input, init) => {
      calls += 1;
      assert.ok(String(input).endsWith("/api/show"));
      assert.deepStrictEqual(JSON.parse(String(init?.body)), { name: "vision-model" });
      return new Response(JSON.stringify({
        capabilities: ["completion", "vision", "tools", "thinking", "embedding"],
      }), { status: 200 });
    };
    try {
      const model = {
        name: "vision-model",
        model: "vision-model",
        size: 100,
        modified_at: "first",
      };
      const service = new ModelCapabilityService(new OllamaService());
      service.updateModels([model]);
      assert.deepStrictEqual(await service.get(model), {
        status: "known",
        completion: true,
        vision: true,
        toolCalling: true,
        thinking: true,
        embeddings: true,
      });
      await service.get(model);
      assert.strictEqual(calls, 1);
      const updated = { ...model, modified_at: "second" };
      service.updateModels([updated]);
      await service.get(updated);
      assert.strictEqual(calls, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("session migration verifies and moves attachment bytes with the transcript", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-attachment-migration-"));
    const source = new SessionStore(path.join(root, "source"));
    const destination = new SessionStore(path.join(root, "destination"));
    const sessionId = "d".repeat(32);
    try {
      await source.initialize();
      await destination.initialize();
      const data = Buffer.from("snapshot source data");
      const reference = await source.attachmentStore.save(sessionId, {
        kind: "file",
        name: "source.txt",
        mediaType: "text/plain",
        estimatedContextCostTokens: 40,
      }, data);
      const session = {
        ...storedSession(sessionId, "Attachment session"),
        chatConversation: [{
          role: "user" as const,
          content: "Use this snapshot",
          attachments: [reference],
        }],
      };
      const lease = await source.acquireSessionLock(sessionId);
      assert.ok(lease);
      await source.saveSession(session, lease);
      await source.releaseSessionLock(lease);

      await assert.rejects(
        source.migrateSessionsTo(destination, async () => {
          throw new Error("Setting update failed.");
        }, false),
        /Setting update failed/i,
      );
      assert.deepStrictEqual(await source.attachmentStore.read(sessionId, reference), data);
      assert.deepStrictEqual(await destination.listSessionFileIds(), []);

      const migration = await source.migrateSessionsTo(
        destination,
        async () => undefined,
        true,
      );
      assert.strictEqual(migration.copied, 1);
      const restored = await destination.loadSession(sessionId);
      assert.ok(restored?.chatConversation[0].attachments?.[0]);
      assert.deepStrictEqual(
        await destination.attachmentStore.read(
          sessionId,
          restored.chatConversation[0].attachments[0],
        ),
        data,
      );
      await assert.rejects(source.attachmentStore.read(sessionId, reference), /unavailable/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("model discovery validates a malformed response", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ unexpected: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    try {
      await assert.rejects(
        new OllamaService().getModels(),
        /invalid model list/i,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("session storage serializes revisions and prevents stale recreation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-session-store-"));
    const first = new SessionStore(root);
    const second = new SessionStore(root);
    const id = "a".repeat(32);
    const base: PersistedSession = {
      schemaVersion: 1,
      revision: 0,
      id,
      title: "First title",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      titleIsCustom: false,
      preferences: {
        mode: "chat",
        systemPrompt: "",
        numCtx: 4096,
        historyEnabled: true,
        maxIterations: 8,
      },
      chatConversation: [{ role: "user", content: "Remember this" }],
      agentConversation: [],
      executionStatus: "completed",
    };
    try {
      await first.initialize();
      await second.initialize();
      const lease = await first.acquireSessionLock(id);
      assert.ok(lease);
      assert.strictEqual(await second.acquireSessionLock(id), undefined);
      assert.strictEqual(await first.saveSession(base, lease), 1);
      const revisions = await Promise.all([
        first.saveSession({ ...base, revision: 1, title: "Second title" }, lease),
        first.saveSession({ ...base, revision: 1, title: "Third title" }, lease),
      ]);
      assert.deepStrictEqual(revisions, [2, 3]);
      assert.strictEqual((await first.loadSession(id))?.revision, 3);

      await first.releaseSessionLock(lease);
      const nextLease = await second.acquireSessionLock(id);
      assert.ok(nextLease);
      await second.deleteSession(id, nextLease);
      await assert.rejects(
        first.saveSession({ ...base, revision: 3 }, lease),
        /editing lock was lost/i,
      );
      assert.strictEqual(await second.loadSession(id), undefined);
      assert.deepStrictEqual((await second.listSessions()).sessions, []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("session corruption is quarantined without hiding other conversations", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-session-recovery-"));
    const store = new SessionStore(root);
    const goodId = "b".repeat(32);
    const damagedId = "c".repeat(32);
    const session: PersistedSession = {
      schemaVersion: 1,
      revision: 0,
      id: goodId,
      title: "Good session",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      titleIsCustom: false,
      preferences: {
        mode: "chat",
        systemPrompt: "",
        numCtx: 4096,
        historyEnabled: true,
        maxIterations: 8,
      },
      chatConversation: [],
      agentConversation: [],
      executionStatus: "idle",
    };
    try {
      await store.initialize();
      const lease = await store.acquireSessionLock(goodId);
      assert.ok(lease);
      await store.saveSession(session, lease);
      await store.releaseSessionLock(lease);
      await writeFile(path.join(root, "sessions", `${damagedId}.json`), "{broken");
      await writeFile(
        path.join(root, "sessions-index.json"),
        JSON.stringify({
          schemaVersion: 1,
          sessions: [
            { id: goodId, title: "Good session", createdAt: 1, updatedAt: 2 },
            { id: damagedId, title: "Broken session", createdAt: 1, updatedAt: 2 },
          ],
        }),
      );

      await assert.rejects(store.loadSession(damagedId), /damaged/i);
      assert.deepStrictEqual(
        (await store.listSessions()).sessions.map((item) => item.id),
        [goodId],
      );
      assert.ok((await readdir(path.join(root, "sessions"))).some((name) =>
        name.startsWith(`${damagedId}.json.corrupt-`),
      ));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("session storage rejects symlinked transcripts without reading their targets", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-session-symlink-"));
    const outsideRoot = await mkdtemp(path.join(os.tmpdir(), "local-ai-session-target-"));
    const store = new SessionStore(root);
    const id = "d".repeat(32);
    const outsideFile = path.join(outsideRoot, "outside.json");
    try {
      await store.initialize();
      await writeFile(outsideFile, "sensitive external data");
      await symlink(outsideFile, path.join(root, "sessions", `${id}.json`));
      await assert.rejects(store.loadSession(id), /damaged/i);
      assert.strictEqual(await readFile(outsideFile, "utf8"), "sensitive external data");
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(outsideRoot, { recursive: true, force: true }),
      ]);
    }
  });

  test("session storage resolves default and custom paths and rejects unavailable directories", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-storage-location-"));
    try {
      assert.deepStrictEqual(
        resolveSessionStorageLocation("", root),
        { path: path.resolve(root), isDefault: true },
      );
      assert.deepStrictEqual(
        resolveSessionStorageLocation(path.join(root, "custom"), root),
        { path: path.join(root, "custom"), isDefault: false },
      );
      assert.throws(
        () => resolveSessionStorageLocation("relative/storage", root),
        /absolute/i,
      );
      assert.strictEqual(await canonicalizeExistingStorageDirectory(root), await realpath(root));
      await assert.rejects(
        canonicalizeExistingStorageDirectory(path.join(root, "unmounted")),
        /ENOENT/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("session storage draft keeps Browse selections separate from synchronized active state", () => {
    const activeDefault = {
      path: "/vscode/global-storage",
      isDefault: true,
      available: true,
    };
    const selectedDirectory = "/media/abdulrahman/Partition-D/local-ai-chat";
    let draft = createSessionStorageDraft(activeDefault);
    draft = updateSessionStoragePath(draft, selectedDirectory);

    const synchronized = synchronizeSessionStorageDraft(draft, {
      path: "/another/window/global-storage",
      isDefault: true,
      available: true,
    });
    assert.strictEqual(synchronized.mode, "custom");
    assert.strictEqual(synchronized.customPath, selectedDirectory);
    assert.strictEqual(sessionStorageDraftNeedsApply(synchronized, activeDefault), true);

    const cancelledPickerDraft = synchronized;
    assert.strictEqual(cancelledPickerDraft.customPath, selectedDirectory);

    draft = updateSessionStorageMode(synchronized, "default");
    assert.strictEqual(draft.customPath, selectedDirectory);
    assert.strictEqual(sessionStorageDraftNeedsApply(draft, activeDefault), false);
    draft = updateSessionStorageMode(draft, "custom");
    assert.strictEqual(draft.customPath, selectedDirectory);
    assert.strictEqual(sessionStorageDraftNeedsApply(draft, activeDefault), true);
  });

  test("copy and move migrations verify destination sessions before cleanup", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-storage-move-"));
    const sourcePath = path.join(root, "source");
    const copyPath = path.join(root, "destination-copy");
    const movePath = path.join(root, "destination-move");
    const source = new SessionStore(sourcePath);
    const copy = new SessionStore(copyPath);
    const destination = new SessionStore(movePath);
    const id = "e".repeat(32);
    try {
      await source.initialize();
      await copy.initialize();
      await destination.initialize();
      const lease = await source.acquireSessionLock(id);
      assert.ok(lease);
      await source.saveSession(storedSession(id, "Move this session"), lease);
      await source.setLastSession(id);
      await source.releaseSessionLock(lease);

      const copyResult = await source.migrateSessionsTo(
        copy,
        async () => undefined,
        false,
      );
      assert.strictEqual(copyResult.copied, 1);
      assert.strictEqual((await source.loadSession(id))?.title, "Move this session");
      assert.strictEqual((await copy.loadSession(id))?.title, "Move this session");

      let settingUpdated = false;
      const result = await source.migrateSessionsTo(
        destination,
        async () => {
          assert.strictEqual((await destination.loadSession(id))?.title, "Move this session");
          settingUpdated = true;
        },
        true,
      );
      assert.strictEqual(settingUpdated, true);
      assert.strictEqual(result.copied, 1);
      assert.deepStrictEqual(result.originalCleanupErrors, []);
      assert.strictEqual(await source.loadSession(id), undefined);
      assert.strictEqual((await destination.loadSession(id))?.title, "Move this session");
      assert.strictEqual((await destination.listSessions()).lastSessionId, id);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("failed migration rolls back copies and destination conflicts are never overwritten", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-storage-rollback-"));
    const source = new SessionStore(path.join(root, "source"));
    const destination = new SessionStore(path.join(root, "destination"));
    const id = "f".repeat(32);
    try {
      await source.initialize();
      await destination.initialize();
      const sourceLease = await source.acquireSessionLock(id);
      assert.ok(sourceLease);
      await source.saveSession(storedSession(id, "Original"), sourceLease);
      await source.releaseSessionLock(sourceLease);

      await assert.rejects(
        source.migrateSessionsTo(destination, async () => {
          throw new Error("Configuration update failed.");
        }, false),
        /Configuration update failed/,
      );
      assert.strictEqual((await source.loadSession(id))?.title, "Original");
      assert.deepStrictEqual(await destination.listSessionFileIds(), []);

      const destinationLease = await destination.acquireSessionLock(id);
      assert.ok(destinationLease);
      await destination.saveSession(storedSession(id, "Do not replace"), destinationLease);
      await destination.releaseSessionLock(destinationLease);
      let settingUpdated = false;
      await assert.rejects(
        source.migrateSessionsTo(destination, async () => { settingUpdated = true; }, false),
        /matching session file/i,
      );
      assert.strictEqual(settingUpdated, false);
      assert.strictEqual((await source.loadSession(id))?.title, "Original");
      assert.strictEqual((await destination.loadSession(id))?.title, "Do not replace");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("migration barriers reject concurrent writers and release after a blocked attempt", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-storage-locks-"));
    const source = new SessionStore(path.join(root, "source"));
    const otherWindow = new SessionStore(path.join(root, "source"));
    const destination = new SessionStore(path.join(root, "destination"));
    const id = "1".repeat(32);
    try {
      await source.initialize();
      await otherWindow.initialize();
      await destination.initialize();
      const sessionLease = await otherWindow.acquireSessionLock(id);
      assert.ok(sessionLease);
      await otherWindow.saveSession(storedSession(id, "Concurrent"), sessionLease);
      await assert.rejects(
        source.migrateSessionsTo(destination, async () => undefined, false),
        /edited in another VS Code window/i,
      );
      let storageSwitchCommitted = false;
      await assert.rejects(
        source.commitStorageSwitchWithoutMigration(async () => {
          storageSwitchCommitted = true;
        }),
        /edited in another VS Code window/i,
      );
      assert.strictEqual(storageSwitchCommitted, false);
      const barrier = await source.acquireMigrationBarrier();
      assert.ok(barrier);
      assert.strictEqual(await otherWindow.acquireSessionLock("2".repeat(32)), undefined);
      await source.releaseMigrationBarrier(barrier);
      const freshLease = await otherWindow.acquireSessionLock("2".repeat(32));
      assert.ok(freshLease);
      await otherWindow.releaseSessionLock(freshLease);
      await otherWindow.releaseSessionLock(sessionLease);
      assert.strictEqual((await source.loadSession(id))?.title, "Concurrent");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("custom storage starts at its configured global directory and never falls back when missing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-configured-storage-"));
    const defaultRoot = path.join(root, "default-global-storage");
    const customRoot = path.join(root, "custom-global-storage");
    const unavailableRoot = path.join(root, "unmounted-storage");
    await mkdir(customRoot, { recursive: true });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ models: [] }), { status: 200 });
    let activeProvider: ChatViewProvider | undefined;
    try {
      const custom = await createTestProvider(defaultRoot, customRoot);
      activeProvider = custom.provider;
      const customView = createMockView();
      custom.provider.resolveWebviewView(customView.view);
      customView.send({ type: "webviewReady" });
      type StorageState = {
        sessionStorage: {
          path: string;
          isDefault: boolean;
          available: boolean;
        };
      };
      const latestStorageState = (view: ReturnType<typeof createMockView>) =>
        [...view.messages].reverse().find((message) => isMessageType(message, "stateSync")) as
          | { state?: StorageState }
          | undefined;
      await waitFor(
        () => latestStorageState(customView)?.state !== undefined,
        "The custom storage state was not synchronized.",
      );
      assert.deepStrictEqual(latestStorageState(customView)?.state?.sessionStorage, {
        path: await realpath(customRoot),
        isDefault: false,
        available: true,
      });
      await assert.rejects(access(path.join(defaultRoot, "sessions")), /ENOENT/);
      await custom.provider.deactivate();
      activeProvider = undefined;

      const unavailable = await createTestProvider(defaultRoot, unavailableRoot);
      activeProvider = unavailable.provider;
      const unavailableView = createMockView();
      unavailable.provider.resolveWebviewView(unavailableView.view);
      unavailableView.send({ type: "webviewReady" });
      await waitFor(
        () => latestStorageState(unavailableView)?.state !== undefined,
        "Unavailable storage information was not synchronized.",
      );
      const unavailableState = latestStorageState(unavailableView)?.state?.sessionStorage;
      assert.strictEqual(unavailableState?.available, false);
      assert.strictEqual(unavailableState?.path, unavailableRoot);
      await assert.rejects(access(path.join(defaultRoot, "sessions")), /ENOENT/);
      await unavailable.provider.deactivate();
      activeProvider = undefined;
    } finally {
      globalThis.fetch = originalFetch;
      await activeProvider?.deactivate();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Browse selection stays a draft until Apply and the global location survives restart", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-storage-apply-"));
    const defaultRoot = path.join(root, "default");
    const customRoot = path.join(root, "custom");
    await mkdir(defaultRoot, { recursive: true });
    await mkdir(customRoot, { recursive: true });
    const configuration = vscode.workspace.getConfiguration("localAI.sessions");
    const previousGlobalPath = configuration.inspect<string>("storagePath")?.globalValue;
    const originalFetch = globalThis.fetch;
    const originalShowOpenDialog = Object.getOwnPropertyDescriptor(
      vscode.window,
      "showOpenDialog",
    );
    const originalShowQuickPick = Object.getOwnPropertyDescriptor(
      vscode.window,
      "showQuickPick",
    );
    let activeProvider: ChatViewProvider | undefined;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ models: [] }), { status: 200 });

    try {
      await configuration.update(
        "storagePath",
        undefined,
        vscode.ConfigurationTarget.Global,
      );
      Object.defineProperty(vscode.window, "showOpenDialog", {
        configurable: true,
        value: async () => [vscode.Uri.file(customRoot)],
      });
      Object.defineProperty(vscode.window, "showQuickPick", {
        configurable: true,
        value: async (items: readonly { action: string }[]) =>
          items.find((item) => item.action === "none"),
      });

      const provider = new ChatViewProvider(
        vscode.Uri.file(path.resolve(__dirname, "../..")),
        vscode.Uri.file(defaultRoot),
        "",
      );
      activeProvider = provider;
      await provider.initialize();
      const view = createMockView();
      provider.resolveWebviewView(view.view);
      view.send({ type: "webviewReady" });

      view.send({ type: "browseSessionStorage" });
      await waitFor(
        () =>
          view.messages.some(
            (message) =>
              isMessageType(message, "sessionStoragePathSelected") &&
              (message as { path?: string }).path === customRoot,
          ),
        "Browse did not return the selected absolute directory.",
      );
      assert.strictEqual(
        configuration.inspect<string>("storagePath")?.globalValue,
        undefined,
        "Browsing must not change the active global storage location.",
      );

      view.send({
        type: "changeSessionStorage",
        isDefault: false,
        path: customRoot,
      });
      await waitFor(
        () =>
          view.messages.some(
            (message) =>
              isMessageType(message, "sessionStorageOperation") &&
              (message as { state?: string }).state === "succeeded",
          ),
        "Applying the selected directory did not finish successfully.",
      );
      assert.strictEqual(
        configuration.inspect<string>("storagePath")?.globalValue,
        customRoot,
        "Apply must persist the custom path in global configuration.",
      );
      await provider.deactivate();
      activeProvider = undefined;

      const restarted = new ChatViewProvider(
        vscode.Uri.file(path.resolve(__dirname, "../..")),
        vscode.Uri.file(defaultRoot),
      );
      activeProvider = restarted;
      await restarted.initialize();
      const restartedView = createMockView();
      restarted.resolveWebviewView(restartedView.view);
      restartedView.send({ type: "webviewReady" });
      const canonicalCustomRoot = await realpath(customRoot);
      await waitFor(
        () =>
          restartedView.messages.some(
            (message) =>
              isMessageType(message, "stateSync") &&
              (message as {
                state?: { sessionStorage?: { path?: string } };
              }).state?.sessionStorage?.path === canonicalCustomRoot,
          ),
        "The custom location was not restored after provider restart.",
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (originalShowOpenDialog) {
        Object.defineProperty(vscode.window, "showOpenDialog", originalShowOpenDialog);
      } else {
        Reflect.deleteProperty(vscode.window, "showOpenDialog");
      }
      if (originalShowQuickPick) {
        Object.defineProperty(vscode.window, "showQuickPick", originalShowQuickPick);
      } else {
        Reflect.deleteProperty(vscode.window, "showQuickPick");
      }
      await activeProvider?.deactivate();
      await configuration.update(
        "storagePath",
        previousGlobalPath,
        vscode.ConfigurationTarget.Global,
      );
      await rm(root, { recursive: true, force: true });
    }
  });

  test("other windows follow a committed global storage change without migrating twice", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-storage-windows-"));
    const sourcePath = path.join(root, "source");
    const destinationPath = path.join(root, "destination");
    await mkdir(sourcePath, { recursive: true });
    await mkdir(destinationPath, { recursive: true });
    const source = new SessionStore(sourcePath);
    const sessionId = "2".repeat(32);
    await source.initialize();
    const sourceLease = await source.acquireSessionLock(sessionId);
    assert.ok(sourceLease);
    await source.saveSession(storedSession(sessionId, "Keep source intact"), sourceLease);
    await source.setLastSession(sessionId);
    await source.releaseSessionLock(sourceLease);

    const configuration = vscode.workspace.getConfiguration("localAI.sessions");
    const previousGlobalPath = configuration.inspect<string>("storagePath")?.globalValue;
    const originalFetch = globalThis.fetch;
    let firstProvider: ChatViewProvider | undefined;
    let secondProvider: ChatViewProvider | undefined;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ models: [] }), { status: 200 });

    try {
      await configuration.update(
        "storagePath",
        sourcePath,
        vscode.ConfigurationTarget.Global,
      );
      firstProvider = new ChatViewProvider(
        vscode.Uri.file(path.resolve(__dirname, "../..")),
        vscode.Uri.file(path.join(root, "first-global")),
      );
      secondProvider = new ChatViewProvider(
        vscode.Uri.file(path.resolve(__dirname, "../..")),
        vscode.Uri.file(path.join(root, "second-global")),
      );
      await Promise.all([firstProvider.initialize(), secondProvider.initialize()]);
      const firstView = createMockView();
      const secondView = createMockView();
      firstProvider.resolveWebviewView(firstView.view);
      secondProvider.resolveWebviewView(secondView.view);
      firstView.send({ type: "webviewReady" });
      secondView.send({ type: "webviewReady" });

      await configuration.update(
        "storagePath",
        destinationPath,
        vscode.ConfigurationTarget.Global,
      );
      const destinationPathCanonical = await realpath(destinationPath);
      const reachedDestination = (view: ReturnType<typeof createMockView>) =>
        view.messages.some(
          (message) =>
            isMessageType(message, "stateSync") &&
            (message as {
              state?: { sessionStorage?: { path?: string } };
            }).state?.sessionStorage?.path === destinationPathCanonical,
        );
      await waitFor(
        () => reachedDestination(firstView) && reachedDestination(secondView),
        "Both windows did not follow the committed global storage location.",
      );
      assert.strictEqual(
        configuration.inspect<string>("storagePath")?.globalValue,
        destinationPath,
        "A listener must not revert the committed global setting.",
      );
      const sourceRecord = JSON.parse(
        await readFile(
          path.join(sourcePath, "sessions", `${sessionId}.json`),
          "utf8",
        ),
      ) as PersistedSession;
      assert.strictEqual(sourceRecord.title, "Keep source intact");
      assert.deepStrictEqual(
        (await readdir(path.join(destinationPath, "sessions"))).filter((name) =>
          name.endsWith(".json"),
        ),
        [],
      );
    } finally {
      globalThis.fetch = originalFetch;
      await Promise.all([
        firstProvider?.deactivate(),
        secondProvider?.deactivate(),
      ]);
      await configuration.update(
        "storagePath",
        previousGlobalPath,
        vscode.ConfigurationTarget.Global,
      );
      await rm(root, { recursive: true, force: true });
    }
  });

  test("session storage cannot change while inference is active", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-storage-active-"));
    const destination = path.join(root, "destination");
    await mkdir(destination, { recursive: true });
    const originalFetch = globalThis.fetch;
    let activeStreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/api/tags")) {
        return new Response(JSON.stringify({
          models: [{
            name: "test-model",
            model: "test-model",
            size: 1200,
            modified_at: "now",
          }],
        }), { status: 200 });
      }
      if (String(input).endsWith("/api/ps")) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      init?.signal?.addEventListener("abort", () => {
        activeStreamController?.error(new DOMException("Aborted", "AbortError"));
      }, { once: true });
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          activeStreamController = controller;
          controller.enqueue(
            new TextEncoder().encode(
              '{"message":{"role":"assistant","content":"working"},"done":false}\n',
            ),
          );
        },
      }), { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
    };

    const { provider } = await createTestProvider();
    const view = createMockView();
    try {
      provider.resolveWebviewView(view.view);
      view.send({ type: "webviewReady" });
      await waitFor(
        () => view.messages.some((message) => isMessageType(message, "models")),
        "The model list did not load.",
      );
      view.send({
        type: "chat",
        requestId: "storage-active-request",
        payload: {
          model: "test-model",
          messages: [{ role: "user", content: "Keep going" }],
          stream: true,
          options: { num_ctx: 4096 },
        },
      });
      await waitFor(
        () => view.messages.some(
          (message) =>
            isMessageType(message, "chatChunk") &&
            (message as { requestId?: string }).requestId === "storage-active-request",
        ),
        "The active request did not start.",
      );
      view.send({
        type: "changeSessionStorage",
        isDefault: false,
        path: destination,
      });
      await waitFor(
        () => view.messages.some(
          (message) =>
            isMessageType(message, "sessionStorageOperation") &&
            (message as { state?: string; message?: string }).state === "failed" &&
            (message as { message?: string }).message?.includes("active inference"),
        ),
        "Storage changes were not blocked during inference.",
      );
      assert.deepStrictEqual(await readdir(destination), []);
      view.send({ type: "cancel", requestId: "storage-active-request" });
      await waitFor(
        () => view.messages.some(
          (message) =>
            isMessageType(message, "chatCancelled") &&
            (message as { requestId?: string }).requestId === "storage-active-request",
        ),
        "The active request could not be stopped explicitly.",
      );
    } finally {
      globalThis.fetch = originalFetch;
      await provider.deactivate();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("context budgeting keeps the current message and complete workspace-safe tool turns", () => {
    const chatContext = selectChatContext(
      [
        { role: "system", content: "System instructions" },
        { role: "user", content: "x".repeat(5000) },
        { role: "assistant", content: "older response" },
        { role: "user", content: "latest question" },
      ],
      { num_ctx: 2048 },
    );
    assert.deepStrictEqual(chatContext.map((message) => message.content), [
      "System instructions",
      "older response",
      "latest question",
    ]);

    const attachmentMessage = {
      role: "user" as const,
      content: "Review this source.",
      attachments: [{
        id: "1".repeat(32),
        kind: "selection" as const,
        name: "App.tsx",
        mediaType: "text/plain",
        sizeBytes: 1,
        contentHash: "0".repeat(64),
        storageRef: `attachments/${"2".repeat(32)}/${"1".repeat(32)}.bin`,
        createdAt: 1,
        estimatedContextCostTokens: 0,
        workspaceRelativePath: `src/${"a".repeat(1900)}`,
        startLine: 1,
        endLine: 1,
      }],
    };
    assert.throws(
      () => selectChatContext([attachmentMessage], { num_ctx: 1024 }),
      /latest message exceed the available model context/i,
    );
    assert.throws(
      () => selectAgentContext([attachmentMessage], { num_ctx: 1024 }, "", []),
      /latest Agent turn exceeds the available model context/i,
    );

    const toolHistory: AgentPayload["messages"] = [
      { role: "user", content: "Old workspace request" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ function: { name: "read_file", arguments: { path: "old.txt" } } }],
      },
      { role: "tool", name: "read_file", content: "old workspace contents" },
      { role: "assistant", content: "Old workspace summary" },
      { role: "user", content: "Current workspace request" },
    ];
    const completeContext = selectAgentContext(
      toolHistory,
      { num_ctx: 4096 },
      "Use only approved workspace tools.",
      [],
    );
    assert.deepStrictEqual(
      completeContext.map((message) => message.role),
      ["user", "assistant", "tool", "assistant", "user"],
    );

    const agentContext = selectAgentContext(
      toolHistory,
      { num_ctx: 4096 },
      "Use only approved workspace tools.",
      [],
      true,
    );
    assert.deepStrictEqual(
      agentContext.map((message) => message.content),
      ["Current workspace request"],
    );

    const incompleteHistory: AgentPayload["messages"] = [
      ...toolHistory.slice(0, 2),
      { role: "user", content: "Another current request" },
    ];
    const safeContext = selectAgentContext(
      incompleteHistory,
      { num_ctx: 4096 },
      "Use only approved workspace tools.",
      [],
    );
    assert.deepStrictEqual(
      safeContext.map((message) => message.content),
      ["Another current request"],
    );
  });

  test("streamed chat separates thinking and content", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        [
          '{"message":{"role":"assistant","thinking":"Inspecting"},"done":false}',
          '{"message":{"role":"assistant","content":"Answer"},"done":false}',
          '{"done":true}',
        ].join("\n"),
        {
          status: 200,
          headers: { "Content-Type": "application/x-ndjson" },
        },
      );
    try {
      const chunks: Array<{ content: string; thinking: string }> = [];
      await new OllamaService().chat(
        {
          model: "gpt-oss:20b",
          messages: [{ role: "user", content: "Test" }],
          stream: true,
          options: { num_ctx: 4096 },
        },
        new AbortController().signal,
        (content, thinking) => chunks.push({ content, thinking }),
      );
      assert.deepStrictEqual(chunks, [
        { content: "", thinking: "Inspecting" },
        { content: "Answer", thinking: "" },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("Ollama monitoring exposes loaded models and final chat statistics", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      if (String(input).endsWith("/api/ps")) {
        return new Response(
          JSON.stringify({
            models: [{ name: "test-model", size: 1200, size_vram: 800 }],
          }),
          { status: 200 },
        );
      }
      return ollamaStream({
        message: { role: "assistant", content: "Done" },
        done: true,
        total_duration: 1_000_000_000,
        load_duration: 100_000_000,
        prompt_eval_count: 12,
        prompt_eval_duration: 300_000_000,
        eval_count: 6,
        eval_duration: 600_000_000,
      });
    };
    try {
      const service = new OllamaService();
      assert.deepStrictEqual(await service.getRunningModels(), [
        { name: "test-model", size: 1200, sizeVram: 800 },
      ]);
      const observations: Array<{ raw: string; stats?: unknown }> = [];
      await service.chat(
        {
          model: "test-model",
          messages: [{ role: "user", content: "Test" }],
          stream: true,
          options: { num_ctx: 4096 },
        },
        new AbortController().signal,
        () => undefined,
        (raw, stats) => observations.push({ raw, stats }),
      );
      assert.strictEqual(observations.length, 1);
      assert.match(observations[0].raw, /"eval_count":6/);
      assert.deepStrictEqual(observations[0].stats, {
        totalDurationNs: 1_000_000_000,
        loadDurationNs: 100_000_000,
        promptEvalCount: 12,
        promptEvalDurationNs: 300_000_000,
        evalCount: 6,
        evalDurationNs: 600_000_000,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("persistent sessions preserve conversations when switching and reopening", async () => {
    const originalFetch = globalThis.fetch;
    let chatCalls = 0;
    let activeStreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let activeRequestAborted = false;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/tags")) {
        return new Response(
          JSON.stringify({
            models: [{
              name: "test-model",
              model: "test-model",
              size: 1200,
              modified_at: "now",
            }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/ps")) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      if (url.endsWith("/api/show")) {
        return new Response(JSON.stringify({
          capabilities: ["completion", "tools"],
        }), { status: 200 });
      }
      chatCalls += 1;
      if (chatCalls === 3) {
        init?.signal?.addEventListener(
          "abort",
          () => {
            activeRequestAborted = true;
            activeStreamController?.error(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              activeStreamController = controller;
              controller.enqueue(
                new TextEncoder().encode(
                  '{"message":{"role":"assistant","content":"still running"},"done":false}\n',
                ),
              );
            },
          }),
          { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
        );
      }
      return ollamaStream({
        message: { role: "assistant", content: `Reply ${chatCalls}` },
        done: true,
      });
    };

    const { provider, storagePath } = await createTestProvider();
    const view = createMockView();
    type SessionState = {
      currentSessionId: string;
      sessions: Array<{ id: string; title: string }>;
      chatConversation: Array<{ role: string; content: string }>;
      activeExecution?: { active: boolean };
    };
    const latestState = (): SessionState | undefined => {
      const message = [...view.messages].reverse().find((item) =>
        isMessageType(item, "stateSync") || isMessageType(item, "sessionLoaded"),
      ) as { state?: SessionState } | undefined;
      return message?.state;
    };
    try {
      provider.resolveWebviewView(view.view);
      view.send({ type: "webviewReady" });
      await waitFor(() => latestState() !== undefined, "The initial state was not received.");
      assert.strictEqual(latestState()?.sessions.length, 0);
      const firstSessionId = latestState()?.currentSessionId;
      assert.ok(firstSessionId);

      const runChat = async (requestId: string, text: string, reply: string) => {
        const payload: ChatPayload = {
          model: "test-model",
          messages: [{ role: "user", content: text }],
          stream: true,
          options: { num_ctx: 4096 },
        };
        view.send({ type: "chat", requestId, payload });
        await waitFor(
          () =>
            view.messages.some(
              (message) =>
                isMessageType(message, "chatDone") &&
                (message as { requestId?: string }).requestId === requestId,
            ),
          `Chat request ${requestId} did not finish; messages: ${JSON.stringify(view.messages.slice(-10))}`,
        );
        await waitFor(
          () =>
            latestState()?.chatConversation.some(
              (message) => message.content === reply,
            ) === true,
          `The response for ${requestId} was not saved to its session.`,
        );
        await waitFor(
          () => latestState()?.activeExecution?.active === false,
          `Request ${requestId} did not reach an idle session state.`,
        );
      };

      await runChat("session-chat-1", "First saved conversation", "Reply 1");
      await waitFor(
        () => latestState()?.sessions.length === 1,
        "The first non-empty session was not persisted.",
      );
      view.send({ type: "newConversation" });
      await waitFor(
        () =>
          latestState()?.sessions.length === 1 &&
          latestState()?.currentSessionId !== firstSessionId &&
          latestState()?.chatConversation.length === 0,
        `Starting a new conversation did not preserve the previous session: ${JSON.stringify(latestState())}; events=${view.messages
          .slice(-5)
          .map((message) =>
            typeof message === "object" && message !== null && "type" in message
              ? String(message.type)
              : "unknown",
          )
          .join(",")}`,
      );
      const secondSessionId = latestState()?.currentSessionId;
      assert.ok(secondSessionId);
      await runChat("session-chat-2", "Second conversation", "Reply 2");
      await waitFor(
        () => latestState()?.sessions.length === 2,
        "The second non-empty session was not persisted.",
      );

      view.send({ type: "switchSession", sessionId: firstSessionId });
      await waitFor(
        () =>
          latestState()?.currentSessionId === firstSessionId &&
          latestState()?.chatConversation.some(
            (message) => message.content === "Reply 1",
          ) === true,
        "Switching back did not restore the first conversation.",
      );
      assert.strictEqual(
        latestState()?.sessions.find((session) => session.id === firstSessionId)?.title,
        "First saved conversation",
      );

      view.send({ type: "switchSession", sessionId: secondSessionId });
      await waitFor(
        () =>
          latestState()?.currentSessionId === secondSessionId &&
          latestState()?.chatConversation.some(
            (message) => message.content === "Reply 2",
          ) === true,
        "Switching forward did not restore the second conversation.",
      );
      assert.strictEqual(chatCalls, 2);

      view.send({
        type: "chat",
        requestId: "session-chat-active",
        payload: {
          model: "test-model",
          messages: [{ role: "user", content: "Keep running" }],
          stream: true,
          options: { num_ctx: 4096 },
        },
      });
      await waitFor(
        () =>
          view.messages.some(
            (message) =>
              isMessageType(message, "chatChunk") &&
              (message as { requestId?: string }).requestId === "session-chat-active",
          ),
        "The active session request did not begin streaming.",
      );
      view.send({ type: "switchSession", sessionId: firstSessionId });
      await waitFor(
        () =>
          latestState()?.currentSessionId === secondSessionId &&
          latestState()?.activeExecution?.active === true,
        "Attempting to switch sessions changed the active conversation.",
      );
      assert.strictEqual(activeRequestAborted, false);
      view.send({ type: "cancel", requestId: "session-chat-active" });
      await waitFor(
        () =>
          view.messages.some(
            (message) =>
              isMessageType(message, "chatCancelled") &&
              (message as { requestId?: string }).requestId === "session-chat-active",
          ),
        "The active session request could not be stopped.",
      );
      assert.strictEqual(activeRequestAborted, true);

      await provider.deactivate();
      const { provider: restartedProvider } = await createTestProvider(storagePath);
      const reopened = createMockView();
      try {
        restartedProvider.resolveWebviewView(reopened.view);
        reopened.send({ type: "webviewReady" });
        const restoredState = (): SessionState | undefined => {
          const message = [...reopened.messages].reverse().find((item) =>
            isMessageType(item, "stateSync"),
          ) as { state?: SessionState } | undefined;
          return message?.state;
        };
        await waitFor(
          () =>
            restoredState()?.currentSessionId === secondSessionId &&
            restoredState()?.sessions.length === 2,
          "The last persisted session was not restored after provider restart.",
        );
        assert.ok(
          restoredState()?.chatConversation.some(
            (message) => message.content === "Keep running",
          ),
        );
        assert.ok(
          restoredState()?.chatConversation.some(
            (message) => message.content === "still running",
          ),
        );
        assert.strictEqual(chatCalls, 3, "Restoration must not replay inference.");
      } finally {
        await restartedProvider.deactivate();
      }
    } finally {
      await provider.deactivate();
      globalThis.fetch = originalFetch;
      await rm(storagePath, { recursive: true, force: true });
    }
  });

  test("chat streaming survives sidebar disposal, restores state, and deduplicates replay", async () => {
    const originalFetch = globalThis.fetch;
    let chatCalls = 0;
    const fetchUrls: string[] = [];
    let aborted = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      fetchUrls.push(url);
      if (url.endsWith("/api/tags")) {
        return new Response(
          JSON.stringify({
            models: [{
              name: "test-model",
              model: "test-model",
              size: 1200,
              modified_at: "now",
            }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/ps")) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      chatCalls += 1;
      init?.signal?.addEventListener(
        "abort",
        () => {
          aborted = true;
          streamController?.error(new DOMException("Aborted", "AbortError"));
        },
        { once: true },
      );
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controller.enqueue(
            new TextEncoder().encode(
              '{"message":{"role":"assistant","content":"streamed "},"done":false}\n',
            ),
          );
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/x-ndjson" },
      });
    };

    const { provider, storagePath } = await createTestProvider();
    const first = createMockView();
    try {
      provider.resolveWebviewView(first.view);
      first.send({ type: "webviewReady" });
      await waitFor(
        () => first.messages.some((message) => isMessageType(message, "models")),
        "The initial webview did not receive model state.",
      );
      const payload: ChatPayload = {
        model: "test-model",
        messages: [{ role: "user", content: "Continue while hidden" }],
        stream: true,
        options: { num_ctx: 4096 },
      };
      const request = { type: "chat", requestId: "lifecycle-stream", payload };
      first.send(request);
      await waitFor(
        () => first.messages.some((message) => isMessageType(message, "chatChunk")),
        "The request did not begin streaming.",
      );

      first.setVisible(false);
      first.dispose();
      assert.strictEqual(aborted, false, "Disposing a hidden view must not abort inference.");

      const reopened = createMockView();
      provider.resolveWebviewView(reopened.view);
      reopened.send({ type: "webviewReady" });
      await waitFor(
        () =>
          reopened.messages.some((message) => {
            if (!isMessageType(message, "stateSync")) {return false;}
            const state = (message as { state?: { activeExecution?: {
              active: boolean;
              streamedContent: string;
            } } }).state;
            return state?.activeExecution?.active === true &&
              state.activeExecution.streamedContent.includes("streamed");
          }),
        "The reopened sidebar did not restore the active stream.",
      );

      reopened.send(request);
      reopened.setVisible(false);
      reopened.setVisible(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(
        chatCalls,
        1,
        `Replayed requests must not start inference twice. Requests: ${fetchUrls.join(", ")}`,
      );
      assert.strictEqual(aborted, false);

      reopened.send({ type: "cancel", requestId: "lifecycle-stream" });
      await waitFor(() => aborted, "The explicit Stop message did not abort inference.");
      await waitFor(
        () => reopened.messages.some((message) => isMessageType(message, "chatCancelled")),
        "The cancelled request did not reach a terminal state.",
      );
    } finally {
      await provider.deactivate();
      globalThis.fetch = originalFetch;
      await rm(storagePath, { recursive: true, force: true });
    }
  });

  test("pending workspace approval survives a failed post and sidebar recreation", async () => {
    const originalFetch = globalThis.fetch;
    const originalApplyEdit = vscode.workspace.applyEdit;
    const originalFolders = [...(vscode.workspace.workspaceFolders ?? [])];
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-approval-lifecycle-"));
    let chatCalls = 0;
    const replies = [
      ollamaStream({
        message: {
          role: "assistant",
          tool_calls: [
            {
              function: {
                name: "create_file",
                arguments: { path: "approved.txt", content: "approved contents\n" },
              },
            },
          ],
        },
        done: true,
      }),
      ollamaStream({
        message: { role: "assistant", content: "The file was created." },
        done: true,
      }),
    ];
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/tags")) {
        return new Response(
          JSON.stringify({
            models: [{
              name: "test-model",
              model: "test-model",
              size: 1200,
              modified_at: "now",
            }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/ps")) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      chatCalls += 1;
      const reply = replies.shift();
      if (!reply) {throw new Error("Unexpected inference request.");}
      return reply;
    };

    const { provider, storagePath } = await createTestProvider();
    const first = createMockView((message) => isMessageType(message, "toolApproval"));
    let releaseApplyEdit: () => void = () => undefined;
    let notifyApplyEditStarted: () => void = () => undefined;
    let applyEditStarted = false;
    const applyEditStartedPromise = new Promise<void>((resolve) => {
      notifyApplyEditStarted = resolve;
    });
    const applyEditGate = new Promise<void>((resolve) => {
      releaseApplyEdit = resolve;
    });
    Object.defineProperty(vscode.workspace, "applyEdit", {
      configurable: true,
      value: async (edit: vscode.WorkspaceEdit) => {
        if (!applyEditStarted) {
          applyEditStarted = true;
          notifyApplyEditStarted();
          await applyEditGate;
        }
        return originalApplyEdit.call(vscode.workspace, edit);
      },
    });
    try {
      assert.strictEqual(
        vscode.workspace.updateWorkspaceFolders(0, originalFolders.length, {
          uri: vscode.Uri.file(root),
          name: "Approval lifecycle test",
        }),
        true,
      );
      assert.strictEqual(vscode.workspace.isTrusted, true);
      provider.resolveWebviewView(first.view);
      first.send({ type: "webviewReady" });
      await waitFor(
        () => first.messages.some((message) => isMessageType(message, "models")),
        "The approval test webview did not receive model state.",
      );

      const payload = agentPayload();
      const request = { type: "agent", requestId: "lifecycle-agent", payload };
      first.send(request);
      await waitFor(
        () => first.messages.some((message) => isMessageType(message, "toolApproval")),
        "The agent did not request approval.",
      );
      assert.strictEqual(chatCalls, 1);
      await assert.rejects(readFile(path.join(root, "approved.txt"), "utf8"));

      const approvalMessage = first.messages.find((message) =>
        isMessageType(message, "toolApproval"),
      ) as { approval: { approvalId: string } };
      first.dispose();
      const reopened = createMockView();
      provider.resolveWebviewView(reopened.view);
      reopened.send({ type: "webviewReady" });
      await waitFor(
        () =>
          reopened.messages.some((message) => {
            if (!isMessageType(message, "stateSync")) {return false;}
            return (message as { state?: { pendingApproval?: {
              approvalId: string;
            } } }).state?.pendingApproval?.approvalId === approvalMessage.approval.approvalId;
          }),
        "The pending approval was not restored in the reopened sidebar.",
      );
      reopened.send(request);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(chatCalls, 1, "Replayed agent requests must not execute tools twice.");
      await assert.rejects(readFile(path.join(root, "approved.txt"), "utf8"));

      reopened.send({
        type: "approveTool",
        approvalId: approvalMessage.approval.approvalId,
        approved: true,
      });
      await applyEditStartedPromise;
      reopened.dispose();
      const duringToolExecution = createMockView();
      provider.resolveWebviewView(duringToolExecution.view);
      duringToolExecution.send({ type: "webviewReady" });
      await waitFor(
        () =>
          duringToolExecution.messages.some((message) => {
            if (!isMessageType(message, "stateSync")) {return false;}
            const state = (message as { state?: {
              activeExecution?: { active: boolean; phase: string };
              pendingApproval?: unknown;
            } }).state;
            return state?.activeExecution?.active === true &&
              state.activeExecution.phase === "executing-tool" &&
              state.pendingApproval === undefined;
          }),
        "The executing tool was not restored after switching views.",
      );
      releaseApplyEdit();
      await waitFor(
        () => chatCalls === 2 &&
          duringToolExecution.messages.some((message) => isMessageType(message, "agentDone")),
        "The explicitly approved agent run did not finish.",
      );
      assert.strictEqual(
        await readFile(path.join(root, "approved.txt"), "utf8"),
        "approved contents\n",
      );
    } finally {
      releaseApplyEdit();
      await provider.deactivate();
      globalThis.fetch = originalFetch;
      Object.defineProperty(vscode.workspace, "applyEdit", {
        configurable: true,
        value: originalApplyEdit,
      });
      const currentFolderCount = vscode.workspace.workspaceFolders?.length ?? 0;
      vscode.workspace.updateWorkspaceFolders(
        0,
        currentFolderCount,
        ...originalFolders.map((folder) => ({
          uri: folder.uri,
          name: folder.name,
        })),
      );
      await rm(root, { recursive: true, force: true });
      await rm(storagePath, { recursive: true, force: true });
    }
  });

  test("workspace tools create directories and new files only after approval", async () => {
    const workspace = await createTemporaryWorkspace();
    try {
      const registry = new ToolRegistry(workspace.service);
      const approvals: string[] = [];
      const approve: Parameters<ToolRegistry["execute"]>[3] = async (request) => {
        approvals.push(request.diff);
        return true;
      };
      const directoryResult = await registry.execute(
        toolCall("create_directory", { path: "src" }),
        { iteration: 1 },
        new AbortController().signal,
        approve,
      );
      assert.strictEqual(directoryResult.approved, true);
      assert.match(directoryResult.result, /Created directory/);

      const fileResult = await registry.execute(
        toolCall("create_file", {
          path: "src/feature.ts",
          content: "export const answer = 42;\n",
        }),
        { iteration: 1 },
        new AbortController().signal,
        approve,
      );
      assert.strictEqual(fileResult.approved, true);
      assert.strictEqual(
        await readFile(path.join(workspace.root, "src/feature.ts"), "utf8"),
        "export const answer = 42;\n",
      );
      assert.strictEqual(approvals.length, 2);
      assert.match(approvals[1], /\+export const answer/);
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("workspace tools reject modifications and never overwrite existing files", async () => {
    const workspace = await createTemporaryWorkspace();
    try {
      await writeFile(path.join(workspace.root, "existing.ts"), "const value = 1;\n");
      const registry = new ToolRegistry(workspace.service);
      const rejected = await registry.execute(
        toolCall("edit_file", {
          path: "existing.ts",
          oldText: "const value = 1;",
          newText: "const value = 2;",
        }),
        { iteration: 1 },
        new AbortController().signal,
        async () => false,
      );
      assert.strictEqual(rejected.approved, false);
      assert.match(rejected.result, /rejected/i);
      await assert.rejects(
        workspace.service.prepareModification({
          kind: "createFile",
          path: "existing.ts",
          content: "overwrite",
        }),
        /never overwrites/i,
      );
      assert.strictEqual(
        await readFile(path.join(workspace.root, "existing.ts"), "utf8"),
        "const value = 1;\n",
      );
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("workspace edit requires one exact match and preserves editor contents", async () => {
    const workspace = await createTemporaryWorkspace();
    try {
      const uri = vscode.Uri.file(path.join(workspace.root, "module.ts"));
      await writeFile(uri.fsPath, "export function value() {\n  return 1;\n}\n");
      const document = await vscode.workspace.openTextDocument(uri);
      const unsaved = new vscode.WorkspaceEdit();
      unsaved.replace(
        uri,
        new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
        "export function value() {\n  return 2;\n}\n",
      );
      assert.strictEqual(await vscode.workspace.applyEdit(unsaved), true);

      const change = await workspace.service.prepareModification({
        kind: "editFile",
        path: "module.ts",
        oldText: "return 2;",
        newText: "return 3;",
      });
      assert.match(change.before, /return 2;/);
      await workspace.service.applyModification(change);
      assert.match(document.getText(), /return 3;/);

      const staleChange = await workspace.service.prepareModification({
        kind: "editFile",
        path: "module.ts",
        oldText: "return 3;",
        newText: "return 4;",
      });
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        uri,
        new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
        "external update",
      );
      assert.strictEqual(await vscode.workspace.applyEdit(edit), true);
      await assert.rejects(
        workspace.service.applyModification(staleChange),
        /changed after the preview/i,
      );

      await writeFile(
        path.join(workspace.root, "ambiguous.ts"),
        "function value() { return 1; return 2; }\n",
      );
      await assert.rejects(
        workspace.service.prepareModification({
          kind: "editFile",
          path: "ambiguous.ts",
          oldText: "return",
          newText: "return 4;",
        }),
        /ambiguous/i,
      );
      await document.save();
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("workspace operations reject traversal, symlinks, and sensitive files", async () => {
    const workspace = await createTemporaryWorkspace();
    const outside = path.join(path.dirname(workspace.root), "outside-agent-test.txt");
    try {
      await writeFile(outside, "outside");
      await symlink(outside, path.join(workspace.root, "escape.txt"));
      await assert.rejects(workspace.service.readFile("../outside-agent-test.txt"));
      await assert.rejects(workspace.service.readFile("escape.txt"), /symbolic links/i);
      await assert.rejects(workspace.service.readFile(".env"));
      await assert.rejects(
        workspace.service.prepareModification({
          kind: "createFile",
          path: "id_rsa",
          content: "private",
        }),
        /sensitive/i,
      );
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
      await rm(outside, { force: true });
    }
  });

  test("Agent mode sends native tool definitions and continues with tool results", async () => {
    const workspace = await createTemporaryWorkspace();
    const originalFetch = globalThis.fetch;
    try {
      await writeFile(path.join(workspace.root, "readme.txt"), "workspace data");
      const replies = [
        ollamaStream({
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              { function: { name: "read_file", arguments: { path: "readme.txt" } } },
            ],
          },
          done: true,
        }),
        ollamaStream({
          message: { role: "assistant", content: "I read the file." },
          done: true,
        }),
      ];
      const payloads: Array<Record<string, unknown>> = [];
      globalThis.fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        payloads.push(body);
        const reply = replies.shift();
        if (!reply) {throw new Error("Unexpected inference request.");}
        return reply;
      };
      const registry = new ToolRegistry(workspace.service);
      const agent = new AgentService(new OllamaService(), registry);
      const result = await agent.run(
        agentPayload(),
        new AbortController().signal,
        {
          onChunk: () => undefined,
          onStatus: () => undefined,
          onToolCall: () => undefined,
          onToolExecution: () => undefined,
          onObservation: () => undefined,
          onApproval: async () => false,
          onToolResult: () => undefined,
          onRequest: () => undefined,
          onHistory: () => undefined,
        },
      );
      assert.strictEqual(payloads.length, 2);
      assert.ok(Array.isArray(payloads[0].tools));
      const toolResult = { role: "tool", name: "read_file", content: "1: workspace data" };
      for (const payload of payloads) {
        const messages = payload.messages as AgentPayload["messages"];
        assert.deepStrictEqual(messages.filter((message) => message.role === "system"), [
          { role: "system", content: AgentService.builtInSystemPrompt },
        ]);
      }
      const continuation = payloads[1].messages as AgentPayload["messages"];
      assert.deepStrictEqual(continuation.at(-1), toolResult);
      assert.ok(!("tools" in new OllamaService().createChatPayload(
        "test-model",
        [{ role: "user", content: "Hi" }],
        { numCtx: 4096 },
      )));
      assert.deepStrictEqual(result.messages.find((message) => message.role === "tool"), toolResult);
      assert.strictEqual(result.messages.at(-1)?.content, "I read the file.");
    } finally {
      globalThis.fetch = originalFetch;
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("Agent budgets compressed tool results and retains the original transcript", async () => {
    const workspace = await createTemporaryWorkspace();
    const originalFetch = globalThis.fetch;
    const resultText = "Repeated tool output\n".repeat(1000);
    const request = agentPayload();
    request.messages.push(
      { role: "assistant", content: "", tool_calls: [toolCall("read_file", { path: "readme.txt" })] },
      { role: "tool", name: "read_file", content: resultText },
    );
    try {
      globalThis.fetch = async (_input, init) => {
        const payload = JSON.parse(String(init?.body)) as AgentPayload;
        const toolResult = payload.messages.at(-1);
        assert.strictEqual(toolResult?.role, "tool");
        assert.strictEqual(toolResult?.name, "read_file");
        assert.match(toolResult.content, /same line repeated 999 more times/);
        return ollamaStream({
          message: { role: "assistant", content: "Done." },
          done: true,
        });
      };
      const agent = new AgentService(new OllamaService(), new ToolRegistry(workspace.service));
      const result = await agent.run(request, new AbortController().signal, {
        onChunk: () => undefined,
        onStatus: () => undefined,
        onToolCall: () => undefined,
        onToolExecution: () => undefined,
        onObservation: () => undefined,
        onApproval: async () => false,
        onToolResult: () => undefined,
        onRequest: () => undefined,
        onHistory: () => undefined,
      });
      assert.strictEqual(result.messages.at(-2)?.content, resultText);
    } finally {
      globalThis.fetch = originalFetch;
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("Agent requests keep image context alongside native tools", async () => {
    const workspace = await createTemporaryWorkspace();
    const originalFetch = globalThis.fetch;
    let payload: Record<string, unknown> | undefined;
    try {
      globalThis.fetch = async (_input, init) => {
        payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return ollamaStream({
          message: { role: "assistant", content: "Image reviewed." },
          done: true,
        });
      };
      const request = agentPayload();
      const reference: AttachmentReference = {
        id: "e".repeat(32),
        kind: "image",
        name: "diagram.png",
        mediaType: "image/png",
        sizeBytes: 16,
        contentHash: "0".repeat(64),
        storageRef: `attachments/${"f".repeat(32)}/${"e".repeat(32)}.bin`,
        createdAt: Date.now(),
        estimatedContextCostTokens: 512,
      };
      request.messages.at(-1)!.attachments = [reference];
      const agent = new AgentService(
        new OllamaService(),
        new ToolRegistry(workspace.service),
      );
      await agent.run(
        request,
        new AbortController().signal,
        {
          onChunk: () => undefined,
          onStatus: () => undefined,
          onToolCall: () => undefined,
          onToolExecution: () => undefined,
          onObservation: () => undefined,
          onApproval: async () => false,
          onToolResult: () => undefined,
          onRequest: () => undefined,
          onHistory: () => undefined,
        },
        {
          resolveMessage: async (message) => ({
            ...message,
            ...(message.role === "user" ? { images: ["local-image-base64"] } : {}),
          }),
        },
      );
      assert.ok(Array.isArray(payload?.tools));
      const messages = payload?.messages as Array<Record<string, unknown>>;
      assert.ok(messages.some(
        (message) =>
          message.role === "user" &&
          Array.isArray(message.images) &&
          message.images[0] === "local-image-base64",
      ));
    } finally {
      globalThis.fetch = originalFetch;
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("Agent mode stops repeated tool calls", async () => {
    const workspace = await createTemporaryWorkspace();
    const originalFetch = globalThis.fetch;
    try {
      const repeated = () => ollamaStream({
        message: {
          role: "assistant",
          tool_calls: [
            { function: { name: "list_directory", arguments: { path: "" } } },
          ],
        },
        done: true,
      });
      const replies = [repeated(), repeated()];
      globalThis.fetch = async () => {
        const reply = replies.shift();
        if (!reply) {throw new Error("Unexpected inference request.");}
        return reply;
      };
      const agent = new AgentService(
        new OllamaService(),
        new ToolRegistry(workspace.service),
      );
      await assert.rejects(
        agent.run(agentPayload(), new AbortController().signal, {
          onChunk: () => undefined,
          onStatus: () => undefined,
          onToolCall: () => undefined,
          onToolExecution: () => undefined,
          onObservation: () => undefined,
          onApproval: async () => false,
          onToolResult: () => undefined,
          onRequest: () => undefined,
          onHistory: () => undefined,
        }),
        /repeated the same tool call/i,
      );
      assert.strictEqual(replies.length, 0);
    } finally {
      globalThis.fetch = originalFetch;
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("Agent mode cancellation aborts an active streamed request", async () => {
    const workspace = await createTemporaryWorkspace();
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (_input, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const signal = init?.signal;
              signal?.addEventListener(
                "abort",
                () => controller.error(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            },
          }),
          { status: 200 },
        );
      const agent = new AgentService(
        new OllamaService(),
        new ToolRegistry(workspace.service),
      );
      const controller = new AbortController();
      const run = agent.run(agentPayload(), controller.signal, {
        onChunk: () => undefined,
        onStatus: () => undefined,
        onToolCall: () => undefined,
        onToolExecution: () => undefined,
        onObservation: () => undefined,
        onApproval: async () => false,
        onToolResult: () => undefined,
        onRequest: () => undefined,
        onHistory: () => undefined,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort();
      await assert.rejects(run);
    } finally {
      globalThis.fetch = originalFetch;
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("tool registry rejects unknown names and invalid arguments", async () => {
    const workspace = await createTemporaryWorkspace();
    try {
      const registry = new ToolRegistry(workspace.service);
      await assert.rejects(
        registry.execute(
          toolCall("unknown_tool", {}),
          { iteration: 1 },
          new AbortController().signal,
          async () => true,
        ),
        /unknown tool/i,
      );
      await assert.rejects(
        registry.execute(
          toolCall("read_file", { path: "../outside" }),
          { iteration: 1 },
          new AbortController().signal,
          async () => true,
        ),
        /traversal/i,
      );
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
    }
  });
});
