import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, parse, relative, resolve, sep } from "node:path";
import * as vscode from "vscode";
import type {
  AttachmentKind,
  AttachmentReference,
  WorkspaceAttachmentCandidate,
} from "./types/attachment.types";
import { isSensitiveWorkspacePath, WorkspaceService } from "../workspace/WorkspaceService";
import { AttachmentStore } from "./AttachmentStore";
import { MAX_ATTACHMENT_BYTES } from "./constants/limits.constants";

const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_PENDING_ATTACHMENTS = 12;

export class AttachmentService {
  constructor(private readonly store: AttachmentStore) {}

  async attachLocalFile(sessionId: string, uri: vscode.Uri): Promise<AttachmentReference> {
    const filePath = await this.assertSafeLocalPath(uri);
    const info = await lstat(filePath);
    if (!info.isFile()) {throw new Error("Choose a regular file to attach.");}
    if (info.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachments are limited to ${MAX_ATTACHMENT_BYTES} bytes.`);
    }
    return this.saveBytes(sessionId, basename(filePath), await readFile(filePath), "file");
  }

  async attachLocalFolder(sessionId: string, uri: vscode.Uri): Promise<AttachmentReference> {
    const directory = await this.assertSafeLocalPath(uri);
    const info = await lstat(directory);
    if (!info.isDirectory()) {throw new Error("Choose a directory to attach.");}
    const filesystemRoot = parse(directory).root;
    const tree = await new WorkspaceService({
      uri: vscode.Uri.file(filesystemRoot),
      name: basename(filesystemRoot) || filesystemRoot,
      index: 0,
    }).readAttachmentFolderTree(
      relative(filesystemRoot, directory).split(sep).join("/"),
    );
    const data = Buffer.from(tree, "utf8");
    return this.saveBytes(
      sessionId,
      basename(directory) || "Selected folder",
      data,
      "folder",
      "text/plain",
    );
  }

  async attachWorkspacePath(
    sessionId: string,
    folder: vscode.WorkspaceFolder,
    candidate: WorkspaceAttachmentCandidate,
  ): Promise<AttachmentReference> {
    if (!vscode.workspace.isTrusted) {
      throw new Error("Workspace attachments require a trusted workspace.");
    }
    const workspace = new WorkspaceService(folder);
    if (candidate.kind === "folder") {
      const tree = await workspace.readAttachmentFolderTree(candidate.path);
      return this.saveBytes(
        sessionId,
        basename(candidate.path) || candidate.path,
        Buffer.from(tree, "utf8"),
        "folder",
        "text/plain",
        candidate.path,
      );
    }
    const bytes = await workspace.readAttachmentFile(candidate.path);
    return this.saveBytes(
      sessionId,
      basename(candidate.path),
      bytes,
      "file",
      undefined,
      candidate.path,
    );
  }

  async attachEditor(
    sessionId: string,
    document: vscode.TextDocument,
    selection?: vscode.Selection,
  ): Promise<AttachmentReference> {
    let workspaceRelativePath: string | undefined;
    if (document.uri.scheme === "file") {
      const filePath = await this.assertSafeLocalPath(document.uri);
      const workspace = vscode.workspace.getWorkspaceFolder(document.uri);
      if (workspace?.uri.scheme === "file") {
        const relativePath = relative(resolve(workspace.uri.fsPath), filePath);
        if (
          relativePath !== ".." &&
          !relativePath.startsWith(`..${sep}`) &&
          !relativePath.startsWith(`../`)
        ) {
          workspaceRelativePath = relativePath.split(sep).join("/");
        }
      }
    }
    const text = selection
      ? document.getText(selection)
      : document.getText();
    if (selection && text.length === 0) {
      throw new Error("Select some editor text before attaching a selection.");
    }
    const startLine = selection ? selection.start.line + 1 : undefined;
    const endLine = selection
      ? selection.end.line +
        (selection.end.line > selection.start.line && selection.end.character === 0 ? 0 : 1)
      : undefined;
    const name = document.uri.scheme === "untitled"
      ? "Untitled editor"
      : basename(document.uri.fsPath);
    return this.saveBytes(
      sessionId,
      name || "Editor content",
      Buffer.from(text, "utf8"),
      selection ? "selection" : "editor",
      "text/plain",
      workspaceRelativePath,
      startLine,
      endLine,
      document.isDirty,
    );
  }

  async attachClipboardText(sessionId: string): Promise<AttachmentReference> {
    const text = await vscode.env.clipboard.readText();
    if (!text.trim()) {throw new Error("The clipboard does not contain text to attach.");}
    return this.saveBytes(
      sessionId,
      "Clipboard text",
      Buffer.from(text, "utf8"),
      "text",
      "text/plain",
    );
  }

  async attachDroppedFile(
    sessionId: string,
    file: { name: string; mediaType: string; dataBase64: string },
  ): Promise<AttachmentReference> {
    if (
      typeof file.name !== "string" ||
      file.name.trim().length === 0 ||
      file.name.length > 256 ||
      typeof file.dataBase64 !== "string" ||
      file.dataBase64.length > Math.ceil(MAX_ATTACHMENT_BYTES * 4 / 3) + 4
    ) {
      throw new Error("The dropped attachment is invalid or too large.");
    }
    const data = Buffer.from(file.dataBase64, "base64");
    if (data.toString("base64") !== file.dataBase64) {
      throw new Error("The dropped attachment has invalid base64 data.");
    }
    if (
      file.mediaType.startsWith("image/") &&
      !this.detectImage(data)
    ) {
      throw new Error("The dropped file is not a supported image.");
    }
    return this.saveBytes(
      sessionId,
      basename(file.name),
      data,
      file.mediaType.startsWith("image/") ? "image" : "file",
      file.mediaType.startsWith("image/") ? file.mediaType : undefined,
    );
  }

  async readText(
    sessionId: string,
    reference: AttachmentReference,
  ): Promise<string> {
    const bytes = await this.store.read(sessionId, reference);
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (text.includes("\0")) {throw new Error("Binary content cannot be added as text.");}
      return text;
    } catch (error) {
      if (error instanceof Error && error.message === "Binary content cannot be added as text.") {
        throw error;
      }
      throw new Error(`Attachment "${reference.name}" is not valid UTF-8 text.`);
    }
  }

  async readImage(
    sessionId: string,
    reference: AttachmentReference,
  ): Promise<Buffer> {
    if (reference.kind !== "image") {
      throw new Error("The requested attachment is not an image.");
    }
    return this.store.read(sessionId, reference);
  }

  validatePendingCount(currentCount: number, additionCount = 1): void {
    if (currentCount + additionCount > MAX_PENDING_ATTACHMENTS) {
      throw new Error(`A conversation can have at most ${MAX_PENDING_ATTACHMENTS} pending attachments.`);
    }
  }

  private async saveBytes(
    sessionId: string,
    name: string,
    bytes: Uint8Array,
    preferredKind: AttachmentKind,
    mediaType?: string,
    sourcePath?: string,
    startLine?: number,
    endLine?: number,
    wasDirty?: boolean,
  ): Promise<AttachmentReference> {
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachments must be between 1 byte and ${MAX_ATTACHMENT_BYTES} bytes.`);
    }
    const image = this.detectImage(bytes);
    if (image) {
      if (preferredKind !== "image" && preferredKind !== "file") {
        throw new Error("Image bytes cannot be attached as text.");
      }
      this.validateImageDimensions(image.width, image.height);
      if (mediaType?.startsWith("image/") && mediaType !== image.mediaType &&
        !(mediaType === "image/jpg" && image.mediaType === "image/jpeg")) {
        throw new Error("The image media type does not match its file contents.");
      }
      return this.store.save(sessionId, {
        kind: "image",
        name,
        mediaType: image.mediaType,
        estimatedContextCostTokens: 512,
        ...(sourcePath ? { workspaceRelativePath: sourcePath } : {}),
      }, bytes);
    }
    if (preferredKind === "image") {
      throw new Error("Only PNG, JPEG and WebP images can be attached.");
    }
    const text = this.decodeText(bytes, name);
    const kind = preferredKind === "file" ? "file" : preferredKind;
    return this.store.save(sessionId, {
      kind,
      name,
      mediaType: "text/plain",
      estimatedContextCostTokens: Math.ceil(Buffer.byteLength(text, "utf8") / 3) + 32,
      ...(sourcePath ? { workspaceRelativePath: sourcePath } : {}),
      ...(startLine === undefined ? {} : { startLine }),
      ...(endLine === undefined ? {} : { endLine }),
      ...(wasDirty === undefined ? {} : { wasDirty }),
    }, Buffer.from(text, "utf8"));
  }

  private decodeText(bytes: Uint8Array, name: string): string {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (text.includes("\0")) {throw new Error("Binary data");}
      return text;
    } catch {
      throw new Error(`"${name}" is binary or is not valid UTF-8 text.`);
    }
  }

  private detectImage(bytes: Uint8Array): {
    mediaType: string;
    width?: number;
    height?: number;
  } | undefined {
    if (
      bytes.byteLength >= 24 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      const data = Buffer.from(bytes);
      return {
        mediaType: "image/png",
        width: data.readUInt32BE(16),
        height: data.readUInt32BE(20),
      };
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return { mediaType: "image/jpeg", ...this.jpegDimensions(bytes) };
    }
    const data = Buffer.from(bytes);
    if (
      bytes.byteLength >= 30 &&
      data.toString("ascii", 0, 4) === "RIFF" &&
      data.toString("ascii", 8, 12) === "WEBP"
    ) {
      if (data.toString("ascii", 12, 16) === "VP8X") {
        return {
          mediaType: "image/webp",
          width: 1 + data.readUIntLE(24, 3),
          height: 1 + data.readUIntLE(27, 3),
        };
      }
      return { mediaType: "image/webp" };
    }
    return undefined;
  }

  private jpegDimensions(bytes: Uint8Array): { width?: number; height?: number } {
    const data = Buffer.from(bytes);
    let offset = 2;
    while (offset + 4 <= data.length) {
      if (data[offset] !== 0xff) {offset += 1; continue;}
      const marker = data[offset + 1];
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) {continue;}
      if (offset + 2 > data.length) {break;}
      const length = data.readUInt16BE(offset);
      if (length < 2 || offset + length > data.length) {break;}
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        return {
          height: data.readUInt16BE(offset + 3),
          width: data.readUInt16BE(offset + 5),
        };
      }
      offset += length;
    }
    return {};
  }

  private validateImageDimensions(width?: number, height?: number): void {
    if (width === undefined || height === undefined) {return;}
    if (
      width <= 0 ||
      height <= 0 ||
      width > 20_000 ||
      height > 20_000 ||
      width * height > MAX_IMAGE_PIXELS
    ) {
      throw new Error("The image dimensions exceed the supported 40-megapixel limit.");
    }
  }

  private async assertSafeLocalPath(uri: vscode.Uri): Promise<string> {
    if (uri.scheme !== "file") {
      throw new Error("Only local file-system attachments are supported.");
    }
    const filePath = resolve(uri.fsPath);
    if (isSensitiveWorkspacePath(filePath)) {
      throw new Error("Attachments from sensitive paths are blocked.");
    }
    const root = parse(filePath).root;
    const pathSegments = filePath.slice(root.length).split(sep).filter(Boolean);
    let current = root;
    for (const segment of pathSegments) {
      current = resolve(current, segment);
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink()) {
          throw new Error("Symbolic links are blocked for attachments.");
        }
      } catch (error) {
        if (this.isErrorCode(error, "ENOENT")) {
          throw new Error("The selected attachment path does not exist.");
        }
        throw error;
      }
    }
    const canonical = await realpath(filePath);
    if (
      process.platform === "win32"
        ? canonical.toLowerCase() !== filePath.toLowerCase()
        : canonical !== filePath
    ) {
      throw new Error("The selected attachment resolves through a symbolic link.");
    }
    return filePath;
  }

  private isErrorCode(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error &&
      (error as NodeJS.ErrnoException).code === code;
  }
}

export interface ResolvedAttachmentContext {
  reference: AttachmentReference;
  text?: string;
}

export function serializeAttachmentContext(
  request: string,
  attachments: ResolvedAttachmentContext[],
): string {
  if (attachments.length === 0) {return request;}
  const typeByKind: Record<AttachmentKind, string> = {
    selection: "editor-selection",
    editor: "complete-editor-document",
    file: "file",
    folder: "folder-structure",
    text: "pasted-text",
    image: "image",
  };
  const blocks = attachments.map(({ reference, text }) => {
    const metadata = [
      `type=${typeByKind[reference.kind]}`,
      `name=${JSON.stringify(reference.name)}`,
      ...(reference.workspaceRelativePath
        ? [`path=${JSON.stringify(reference.workspaceRelativePath)}`]
        : reference.kind === "selection" || reference.kind === "editor"
          ? [`path=${JSON.stringify("(not in workspace)")}`]
          : []),
      ...(reference.kind === "selection"
        ? [`lines=${reference.startLine ?? "?"}-${reference.endLine ?? "?"}`]
        : []),
    ];
    const header = `[attachment ${metadata.join(" ")}]`;
    if (reference.kind === "image") {
      return `${header}\n[image data supplied separately]\n[/attachment]`;
    }
    return [
      header,
      "[begin attachment content]",
      text ?? "",
      "[end attachment content]",
      "[/attachment]",
    ].join("\n");
  });
  return [
    "[user request]",
    request,
    "[/user request]",
    "[attached reference context]",
    ...blocks,
    "[/attached reference context]",
  ].join("\n");
}
