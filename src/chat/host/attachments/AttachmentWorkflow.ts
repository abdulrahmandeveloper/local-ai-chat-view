import * as vscode from "vscode";
import { AttachmentService } from "../../../attachments/AttachmentService";
import {
  MAX_SESSION_ATTACHMENT_BYTES,
  MAX_SESSION_ATTACHMENT_COUNT,
} from "../../../attachments/constants/limits.constants";
import type { AttachmentReference } from "../../../attachments/types/attachment.types";
import { WorkspaceService } from "../../../workspace/WorkspaceService";
import type { WebviewRequest } from "../../shared/protocol/types/request.types";
import type { ExtensionResponse } from "../../shared/protocol/types/response.types";
import type { SessionStorageCoordinator } from "../sessions/SessionStorageCoordinator";
import type { ChatSession } from "../types/execution.types";

export type AttachmentCommand =
  | "attachFiles"
  | "attachImages"
  | "attachFolder"
  | "attachActiveEditor"
  | "attachSelection"
  | "attachClipboardText";

interface AttachmentWorkflowDependencies {
  storage: Pick<
    SessionStorageCoordinator,
    "store" | "ready" | "changing" | "storageUnavailableMessage"
  >;
  getSession(): ChatSession;
  save(): Promise<void>;
  hasActiveRequests(): boolean;
  getWorkspace(): vscode.WorkspaceFolder | undefined;
  setWorkspace(folder: vscode.WorkspaceFolder): void;
  selectTrustedWorkspace(): Promise<vscode.WorkspaceFolder>;
  post(view: vscode.WebviewView, message: ExtensionResponse): Promise<boolean>;
  postState(view: vscode.WebviewView): Promise<void>;
  errorMessage(error: unknown): string;
}

export class AttachmentWorkflow {
  private mutationInProgress = false;

  constructor(private readonly dependencies: AttachmentWorkflowDependencies) {}

  get mutating(): boolean {
    return this.mutationInProgress;
  }

  private get session(): ChatSession {
    return this.dependencies.getSession();
  }

  private get attachmentService(): AttachmentService {
    return new AttachmentService(
      this.dependencies.storage.store.attachmentStore,
    );
  }

  async handle(
    view: vscode.WebviewView | undefined,
    request: WebviewRequest,
  ): Promise<void> {
    switch (request.type) {
      case "attachFiles":
      case "attachImages":
        await this.browseAttachments(view, request.type === "attachImages");
        break;
      case "attachFolder":
        await this.browseAttachmentFolder(view);
        break;
      case "attachActiveEditor":
      case "attachSelection":
        await this.attachActiveEditor(view, request.type === "attachSelection");
        break;
      case "attachClipboardText":
        await this.addAttachment(view, () =>
          this.attachmentService.attachClipboardText(this.session.id),
        );
        break;
      case "attachDroppedFiles":
        await this.attachDroppedFiles(view, request.files);
        break;
      case "attachWorkspacePath":
        await this.addAttachment(view, async () => {
          const folder = await this.currentAttachmentWorkspace();
          return this.attachmentService.attachWorkspacePath(
            this.session.id,
            folder,
            request.candidate,
          );
        });
        break;
      case "removePendingAttachment":
        if (view) {
          await this.removePendingAttachment(view, request.attachmentId);
        }
        break;
      case "loadAttachmentPreview":
        if (view) {
          await this.loadAttachmentPreview(view, request.attachmentId);
        }
        break;
      case "searchWorkspaceAttachments":
        if (view) {
          await this.searchWorkspaceAttachments(view, request.query);
        }
        break;
    }
  }

  private async browseAttachments(
    view: vscode.WebviewView | undefined,
    imagesOnly: boolean,
  ): Promise<void> {
    try {
      const selection = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: true,
        ...(imagesOnly
          ? { filters: { Images: ["png", "jpg", "jpeg", "webp"] } }
          : {}),
        openLabel: imagesOnly ? "Attach images" : "Attach files",
      });
      if (!selection?.length) {
        return;
      }
      const service = this.attachmentService;
      await this.addAttachments(
        view,
        selection.map((uri) => async () => {
          const reference = await service.attachLocalFile(this.session.id, uri);
          if (imagesOnly && reference.kind !== "image") {
            await this.dependencies.storage.store.attachmentStore.remove(
              this.session.id,
              reference.id,
            );
            throw new Error(`"${reference.name}" is not a supported image.`);
          }
          return reference;
        }),
      );
    } catch (error) {
      await this.postAttachmentError(view, error);
    }
  }

  private async browseAttachmentFolder(
    view: vscode.WebviewView | undefined,
  ): Promise<void> {
    try {
      const selection = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: "Attach folder tree",
      });
      if (!selection?.[0]) {
        return;
      }
      await this.addAttachment(view, () =>
        this.attachmentService.attachLocalFolder(this.session.id, selection[0]),
      );
    } catch (error) {
      await this.postAttachmentError(view, error);
    }
  }

  private async attachActiveEditor(
    view: vscode.WebviewView | undefined,
    selectionOnly: boolean,
  ): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      await this.postAttachmentError(
        view,
        new Error("Open a text editor before attaching its contents."),
      );
      return;
    }
    await this.addAttachment(view, () =>
      this.attachmentService.attachEditor(
        this.session.id,
        editor.document,
        selectionOnly ? editor.selection : undefined,
      ),
    );
  }

  private async attachDroppedFiles(
    view: vscode.WebviewView | undefined,
    files: Array<{ name: string; mediaType: string; dataBase64: string }>,
  ): Promise<void> {
    const service = this.attachmentService;
    await this.addAttachments(
      view,
      files.map(
        (file) => () => service.attachDroppedFile(this.session.id, file),
      ),
    );
  }

  private async addAttachment(
    view: vscode.WebviewView | undefined,
    create: () => Promise<AttachmentReference>,
  ): Promise<void> {
    await this.addAttachments(view, [create]);
  }

  private async addAttachments(
    view: vscode.WebviewView | undefined,
    create: Array<() => Promise<AttachmentReference>>,
  ): Promise<void> {
    if (this.session.readOnly) {
      await this.postAttachmentError(
        view,
        new Error("This session is read-only in another VS Code window."),
      );
      return;
    }
    if (!this.dependencies.storage.ready) {
      await this.postAttachmentError(
        view,
        new Error(this.dependencies.storage.storageUnavailableMessage()),
      );
      return;
    }
    if (
      this.dependencies.hasActiveRequests() ||
      this.dependencies.storage.changing
    ) {
      await this.postAttachmentError(
        view,
        new Error(
          "Stop the active request or storage operation before changing attachments.",
        ),
      );
      return;
    }
    if (this.mutationInProgress) {
      await this.postAttachmentError(
        view,
        new Error("An attachment operation is already in progress."),
      );
      return;
    }
    const pending = this.session.pendingAttachments ?? [];
    try {
      this.attachmentService.validatePendingCount(
        pending.length,
        create.length,
      );
    } catch (error) {
      await this.postAttachmentError(view, error);
      return;
    }
    this.mutationInProgress = true;
    let added = false;
    let committed = false;
    const originalPending = [...pending];
    try {
      this.session.pendingAttachments ??= [];
      for (const createAttachment of create) {
        const reference = await createAttachment();
        const existing = this.sessionAttachmentReferences();
        const totalBytes = existing.reduce(
          (sum, item) => sum + item.sizeBytes,
          0,
        );
        if (
          existing.length >= MAX_SESSION_ATTACHMENT_COUNT ||
          totalBytes + reference.sizeBytes > MAX_SESSION_ATTACHMENT_BYTES
        ) {
          await this.dependencies.storage.store.attachmentStore.remove(
            this.session.id,
            reference.id,
          );
          throw new Error(
            `This session is limited to ${MAX_SESSION_ATTACHMENT_COUNT} attachments and ${MAX_SESSION_ATTACHMENT_BYTES / (1024 * 1024)} MiB of attachment data.`,
          );
        }
        this.session.pendingAttachments.push(reference);
        added = true;
      }
      if (added) {
        await this.dependencies.save();
        committed = true;
        if (view) {
          await this.dependencies.post(view, {
            type: "attachmentsUpdated",
            sessionId: this.session.id,
            attachments: this.session.pendingAttachments,
          });
          await this.dependencies.postState(view);
        } else {
          await vscode.window.showInformationMessage(
            `Added ${create.length} attachment(s) to the current conversation.`,
          );
        }
      }
    } catch (error) {
      let reportedError: unknown = error;
      if (added && !committed) {
        try {
          await this.dependencies.save();
          committed = true;
          if (view) {
            await this.dependencies.postState(view);
          }
        } catch (saveError) {
          const newReferences = (this.session.pendingAttachments ?? []).filter(
            (item) =>
              !originalPending.some((previous) => previous.id === item.id),
          );
          const cleanupErrors: string[] = [];
          for (const reference of newReferences) {
            try {
              await this.dependencies.storage.store.attachmentStore.remove(
                this.session.id,
                reference.id,
              );
            } catch (cleanupError) {
              cleanupErrors.push(this.dependencies.errorMessage(cleanupError));
            }
          }
          this.session.pendingAttachments = originalPending;
          reportedError = new Error(
            `Unable to save attachments: ${this.dependencies.errorMessage(saveError)}` +
              (cleanupErrors.length > 0
                ? ` Attachment cleanup also failed: ${cleanupErrors.join("; ")}`
                : ""),
          );
        }
      }
      await this.postAttachmentError(view, reportedError);
    } finally {
      this.mutationInProgress = false;
    }
  }

  private async removePendingAttachment(
    view: vscode.WebviewView,
    attachmentId: string,
  ): Promise<void> {
    if (this.dependencies.hasActiveRequests() || this.session.readOnly) {
      await this.postAttachmentError(
        view,
        new Error(
          "Attachments cannot be changed while this session is busy or read-only.",
        ),
      );
      return;
    }
    const pending = this.session.pendingAttachments ?? [];
    const index = pending.findIndex((item) => item.id === attachmentId);
    if (index < 0) {
      return;
    }
    const reference = pending[index];
    let persisted = false;
    try {
      pending.splice(index, 1);
      await this.dependencies.save();
      persisted = true;
      await this.dependencies.post(view, {
        type: "attachmentsUpdated",
        sessionId: this.session.id,
        attachments: pending,
      });
      await this.dependencies.postState(view);
      await this.dependencies.storage.store.attachmentStore.remove(
        this.session.id,
        attachmentId,
      );
    } catch (error) {
      if (!persisted && !pending.some((item) => item.id === attachmentId)) {
        pending.splice(Math.min(index, pending.length), 0, reference);
      }
      await this.postAttachmentError(view, error);
    }
  }

  private async loadAttachmentPreview(
    view: vscode.WebviewView,
    attachmentId: string,
  ): Promise<void> {
    const reference = this.findSessionAttachment(attachmentId);
    if (!reference || reference.kind !== "image") {
      await this.postAttachmentError(
        view,
        new Error("The requested image is not part of this session."),
      );
      return;
    }
    try {
      const bytes = await this.attachmentService.readImage(
        this.session.id,
        reference,
      );
      await this.dependencies.post(view, {
        type: "attachmentPreview",
        attachmentId,
        dataUri: `data:${reference.mediaType};base64,${bytes.toString("base64")}`,
      });
    } catch (error) {
      await this.postAttachmentError(view, error);
    }
  }

  private async searchWorkspaceAttachments(
    view: vscode.WebviewView,
    query: string,
  ): Promise<void> {
    try {
      const folder = await this.currentAttachmentWorkspace();
      const candidates = await new WorkspaceService(
        folder,
      ).findAttachmentCandidates(query);
      await this.dependencies.post(view, {
        type: "workspaceAttachmentSuggestions",
        query,
        candidates,
      });
    } catch (error) {
      await this.dependencies.post(view, {
        type: "workspaceAttachmentSuggestions",
        query,
        candidates: [],
      });
      await this.postAttachmentError(view, error);
    }
  }

  private async currentAttachmentWorkspace(): Promise<vscode.WorkspaceFolder> {
    if (!vscode.workspace.isTrusted) {
      throw new Error("Workspace attachments require a trusted workspace.");
    }
    const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
    if (workspaceFolders.length === 0) {
      throw new Error(
        "Open a local workspace to search or attach workspace files.",
      );
    }
    const current = this.dependencies.getWorkspace();
    if (
      current &&
      workspaceFolders.some(
        (folder) => folder.uri.toString() === current.uri.toString(),
      )
    ) {
      return current;
    }
    if (workspaceFolders.length === 1) {
      this.dependencies.setWorkspace(workspaceFolders[0]);
      return workspaceFolders[0];
    }
    return this.dependencies.selectTrustedWorkspace();
  }

  private findSessionAttachment(
    attachmentId: string,
  ): AttachmentReference | undefined {
    return this.sessionAttachmentReferences().find(
      (item) => item.id === attachmentId,
    );
  }

  private sessionAttachmentReferences(): AttachmentReference[] {
    const all = [
      ...(this.session.pendingAttachments ?? []),
      ...this.session.chatConversation.flatMap(
        (message) => message.attachments ?? [],
      ),
      ...this.session.agentConversation.flatMap(
        (message) => message.attachments ?? [],
      ),
    ];
    return [...new Map(all.map((item) => [item.id, item])).values()];
  }

  private async postAttachmentError(
    view: vscode.WebviewView | undefined,
    error: unknown,
  ): Promise<void> {
    const message = this.dependencies.errorMessage(error);
    if (view) {
      await this.dependencies.post(view, { type: "attachmentError", message });
    } else {
      await vscode.window.showErrorMessage(message);
    }
  }
}
