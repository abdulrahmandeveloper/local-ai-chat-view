import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { AttachmentKind, AttachmentReference } from "../chat/types";

const sessionIdPattern = /^[a-f0-9]{32}$/;
const attachmentIdPattern = /^[a-f0-9]{32}$/;
export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
export const MAX_SESSION_ATTACHMENT_BYTES = 64 * 1024 * 1024;
export const MAX_SESSION_ATTACHMENT_COUNT = 100;
export const MAX_REQUEST_ATTACHMENT_BYTES = 16 * 1024 * 1024;
export const MAX_IMAGES_PER_REQUEST = 4;
const MAX_ATTACHMENT_NAME_LENGTH = 256;
const MAX_ATTACHMENT_METADATA_BYTES = 16 * 1024;

export class AttachmentStore {
  private readonly attachmentsRoot: string;

  constructor(private readonly storageRoot: string) {
    this.attachmentsRoot = join(storageRoot, "attachments");
  }

  async save(
    sessionId: string,
    details: {
      kind: AttachmentKind;
      name: string;
      mediaType: string;
      estimatedContextCostTokens: number;
      workspaceRelativePath?: string;
      startLine?: number;
      endLine?: number;
      wasDirty?: boolean;
    },
    data: Uint8Array,
  ): Promise<AttachmentReference> {
    this.assertSessionId(sessionId);
    this.validateDetails(details);
    if (data.byteLength === 0 || data.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachments must be between 1 byte and ${MAX_ATTACHMENT_BYTES} bytes.`);
    }

    const id = randomBytes(16).toString("hex");
    const reference: AttachmentReference = {
      id,
      ...details,
      sizeBytes: data.byteLength,
      contentHash: this.hash(data),
      storageRef: `attachments/${sessionId}/${id}.bin`,
      createdAt: Date.now(),
    };
    const directory = await this.ensureSessionDirectory(sessionId);
    const dataPath = join(directory, `${id}.bin`);
    const metadataPath = join(directory, `${id}.json`);
    try {
      await writeFile(dataPath, data, { flag: "wx", mode: 0o600 });
      await writeFile(metadataPath, JSON.stringify(reference), {
        flag: "wx",
        mode: 0o600,
      });
      await chmod(directory, 0o700);
      return reference;
    } catch (error) {
      await rm(dataPath, { force: true });
      await rm(metadataPath, { force: true });
      throw error;
    }
  }

  async read(sessionId: string, reference: AttachmentReference): Promise<Buffer> {
    this.assertSessionId(sessionId);
    this.assertReference(sessionId, reference);
    const directory = await this.sessionDirectory(sessionId);
    if (!directory) {
      throw new Error("The stored attachment is unavailable.");
    }
    const metadataPath = join(directory, `${reference.id}.json`);
    const dataPath = join(directory, `${reference.id}.bin`);
    const metadataInfo = await lstat(metadataPath);
    const dataInfo = await lstat(dataPath);
    if (
      metadataInfo.size > MAX_ATTACHMENT_METADATA_BYTES ||
      dataInfo.size > MAX_ATTACHMENT_BYTES
    ) {
      throw new Error("The stored attachment exceeds its size limit.");
    }
    await this.assertRegularFile(metadataPath);
    await this.assertRegularFile(dataPath);
    const metadata: unknown = JSON.parse(await readFile(metadataPath, "utf8"));
    if (!this.isReference(metadata) || !this.sameReference(metadata, reference)) {
      throw new Error("The stored attachment metadata does not match this session.");
    }
    const bytes = await readFile(dataPath);
    if (
      bytes.byteLength !== reference.sizeBytes ||
      this.hash(bytes) !== reference.contentHash
    ) {
      throw new Error("The stored attachment failed its integrity check.");
    }
    return bytes;
  }

  async remove(sessionId: string, attachmentId: string): Promise<void> {
    this.assertSessionId(sessionId);
    this.assertAttachmentId(attachmentId);
    const directory = await this.sessionDirectory(sessionId);
    if (!directory) {return;}
    for (const extension of [".json", ".bin"]) {
      const filePath = join(directory, `${attachmentId}${extension}`);
      try {
        await this.assertRegularFile(filePath);
        await rm(filePath);
      } catch (error) {
        if (!this.isErrorCode(error, "ENOENT")) {throw error;}
      }
    }
    if ((await readdir(directory)).length === 0) {
      await rm(directory, { recursive: false });
    }
  }

  async removeSession(sessionId: string): Promise<void> {
    this.assertSessionId(sessionId);
    const directory = await this.sessionDirectory(sessionId);
    if (!directory) {return;}
    await rm(directory, { recursive: true });
  }

  async copySessionTo(
    destination: AttachmentStore,
    sessionId: string,
    references: AttachmentReference[] = [],
  ): Promise<boolean> {
    this.assertSessionId(sessionId);
    const sourceDirectory = await this.sessionDirectory(sessionId);
    if (!sourceDirectory) {
      if (references.length > 0) {
        throw new Error("Referenced session attachments are missing from the source storage.");
      }
      return false;
    }
    const names = await readdir(sourceDirectory);
    if (names.length > MAX_SESSION_ATTACHMENT_COUNT * 2) {
      throw new Error("The session contains too many attachment files to migrate.");
    }
    const targetDirectory = join(destination.attachmentsRoot, sessionId);
    await destination.ensureAttachmentsRoot();
    try {
      await lstat(targetDirectory);
      throw new Error("The destination already contains attachment data for this session.");
    } catch (error) {
      if (!this.isErrorCode(error, "ENOENT")) {throw error;}
    }
    await mkdir(targetDirectory, { mode: 0o700 });
    await destination.assertContainedDirectory(targetDirectory);
    try {
      const copiedNames = new Set<string>();
      const attachmentIds = new Set(
        names.map((name) => /^([a-f0-9]{32})\./.exec(name)?.[1]).filter(
          (id): id is string => id !== undefined,
        ),
      );
      if (
        attachmentIds.size > MAX_SESSION_ATTACHMENT_COUNT ||
        names.length !== attachmentIds.size * 2
      ) {
        throw new Error("The session contains invalid or excessive attachment data.");
      }
      let totalDataBytes = 0;
      for (const name of names) {
        const match = /^([a-f0-9]{32})\.(json|bin)$/.exec(name);
        if (!match) {
          throw new Error("The session attachment directory contains an unexpected file.");
        }
        const sourcePath = join(sourceDirectory, name);
        await this.assertRegularFile(sourcePath);
        const info = await lstat(sourcePath);
        const fileLimit = match[2] === "bin"
          ? MAX_ATTACHMENT_BYTES
          : MAX_ATTACHMENT_METADATA_BYTES;
        if (info.size > fileLimit) {
          throw new Error("An attachment file exceeds its migration size limit.");
        }
        if (match[2] === "bin") {
          totalDataBytes += info.size;
          if (totalDataBytes > MAX_SESSION_ATTACHMENT_BYTES) {
            throw new Error("The session exceeds the attachment migration size limit.");
          }
        }
        const bytes = await readFile(sourcePath);
        if (match[2] === "json") {
          const metadata: unknown = JSON.parse(bytes.toString("utf8"));
          if (
            !this.isReference(metadata) ||
            metadata.id !== match[1] ||
            metadata.storageRef !== `attachments/${sessionId}/${match[1]}.bin`
          ) {
            throw new Error("Attachment metadata failed migration validation.");
          }
        } else {
          const metadataPath = join(sourceDirectory, `${match[1]}.json`);
          await this.assertRegularFile(metadataPath);
          const metadata: unknown = JSON.parse(await readFile(metadataPath, "utf8"));
          if (
            !this.isReference(metadata) ||
            metadata.id !== match[1] ||
            metadata.sizeBytes !== bytes.byteLength ||
            metadata.contentHash !== this.hash(bytes)
          ) {
            throw new Error("Attachment data failed migration verification.");
          }
        }
        const targetPath = join(targetDirectory, name);
        await writeFile(targetPath, bytes, { flag: "wx", mode: 0o600 });
        copiedNames.add(name);
        const copied = await readFile(targetPath);
        if (this.hash(copied) !== this.hash(bytes)) {
          throw new Error("Attachment data failed destination verification.");
        }
      }
      const ids = new Set(
        names.map((name) => /^([a-f0-9]{32})\./.exec(name)?.[1]).filter(
          (id): id is string => id !== undefined,
        ),
      );
      const metadataReferences = new Map<string, AttachmentReference>();
      for (const name of names.filter((item) => item.endsWith(".json"))) {
        const metadata: unknown = JSON.parse(
          await readFile(join(sourceDirectory, name), "utf8"),
        );
        if (this.isReference(metadata)) {
          metadataReferences.set(metadata.id, metadata);
        }
      }
      for (const id of ids) {
        if (!copiedNames.has(`${id}.json`) || !copiedNames.has(`${id}.bin`)) {
          throw new Error("Attachment migration found an incomplete attachment pair.");
        }
      }
      for (const reference of references) {
        const metadata = metadataReferences.get(reference.id);
        if (!metadata || !this.sameReference(metadata, reference)) {
          throw new Error("A referenced attachment failed source metadata verification.");
        }
      }
      await chmod(targetDirectory, 0o700);
      return true;
    } catch (error) {
      await rm(targetDirectory, { recursive: true, force: true });
      throw error;
    }
  }

  private async ensureSessionDirectory(sessionId: string): Promise<string> {
    await this.ensureAttachmentsRoot();
    const directory = join(this.attachmentsRoot, sessionId);
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (!this.isErrorCode(error, "EEXIST")) {throw error;}
    }
    await this.assertContainedDirectory(directory);
    await chmod(directory, 0o700);
    return directory;
  }

  private async ensureAttachmentsRoot(): Promise<void> {
    try {
      await mkdir(this.attachmentsRoot, { recursive: true, mode: 0o700 });
    } catch (error) {
      if (!this.isErrorCode(error, "EEXIST")) {throw error;}
    }
    await this.assertContainedDirectory(this.attachmentsRoot);
    await chmod(this.attachmentsRoot, 0o700);
  }

  private async sessionDirectory(sessionId: string): Promise<string | undefined> {
    const directory = join(this.attachmentsRoot, sessionId);
    try {
      await this.assertContainedDirectory(directory);
      return directory;
    } catch (error) {
      if (this.isErrorCode(error, "ENOENT")) {return undefined;}
      throw error;
    }
  }

  private async assertContainedDirectory(directory: string): Promise<void> {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("Attachment storage must not contain symbolic links.");
    }
    const root = await realpath(this.storageRoot);
    const resolved = await realpath(directory);
    const pathFromRoot = relative(root, resolved);
    if (
      pathFromRoot === ".." ||
      pathFromRoot.startsWith(`..${sep}`) ||
      isAbsolute(pathFromRoot)
    ) {
      throw new Error("Attachment storage resolves outside the session storage directory.");
    }
  }

  private async assertRegularFile(filePath: string): Promise<void> {
    const info = await lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error("Attachment files must be regular files, not symbolic links.");
    }
  }

  private validateDetails(details: {
    kind: AttachmentKind;
    name: string;
    mediaType: string;
    estimatedContextCostTokens: number;
    workspaceRelativePath?: string;
    startLine?: number;
    endLine?: number;
    wasDirty?: boolean;
  }): void {
    if (
      !["file", "folder", "editor", "selection", "image", "text"].includes(details.kind) ||
      typeof details.name !== "string" ||
      details.name.trim().length === 0 ||
      details.name.length > MAX_ATTACHMENT_NAME_LENGTH ||
      !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(details.mediaType) ||
      !Number.isInteger(details.estimatedContextCostTokens) ||
      details.estimatedContextCostTokens < 0 ||
      (details.workspaceRelativePath !== undefined &&
        (details.workspaceRelativePath.length > 2048 ||
          details.workspaceRelativePath.includes("\0"))) ||
      (details.startLine !== undefined &&
        (!Number.isInteger(details.startLine) || details.startLine < 1)) ||
      (details.endLine !== undefined &&
        (!Number.isInteger(details.endLine) || details.endLine < 1)) ||
      (details.wasDirty !== undefined && typeof details.wasDirty !== "boolean")
    ) {
      throw new Error("Attachment metadata is invalid.");
    }
  }

  private assertReference(
    sessionId: string,
    reference: AttachmentReference,
  ): void {
    if (
      !this.isReference(reference) ||
      reference.storageRef !== `attachments/${sessionId}/${reference.id}.bin`
    ) {
      throw new Error("The attachment reference is invalid for this session.");
    }
  }

  private isReference(value: unknown): value is AttachmentReference {
    if (typeof value !== "object" || value === null) {return false;}
    const item = value as Record<string, unknown>;
    return (
      typeof item.id === "string" &&
      attachmentIdPattern.test(item.id) &&
      typeof item.kind === "string" &&
      ["file", "folder", "editor", "selection", "image", "text"].includes(item.kind) &&
      typeof item.name === "string" &&
      typeof item.mediaType === "string" &&
      typeof item.sizeBytes === "number" &&
      Number.isInteger(item.sizeBytes) &&
      item.sizeBytes > 0 &&
      item.sizeBytes <= MAX_ATTACHMENT_BYTES &&
      typeof item.contentHash === "string" &&
      /^[a-f0-9]{64}$/.test(item.contentHash) &&
      typeof item.storageRef === "string" &&
      typeof item.createdAt === "number" &&
      Number.isFinite(item.createdAt) &&
      typeof item.estimatedContextCostTokens === "number" &&
      Number.isInteger(item.estimatedContextCostTokens) &&
      item.estimatedContextCostTokens >= 0
    );
  }

  private sameReference(left: AttachmentReference, right: AttachmentReference): boolean {
    return (
      left.id === right.id &&
      left.kind === right.kind &&
      left.name === right.name &&
      left.mediaType === right.mediaType &&
      left.sizeBytes === right.sizeBytes &&
      left.contentHash === right.contentHash &&
      left.storageRef === right.storageRef &&
      left.createdAt === right.createdAt &&
      left.estimatedContextCostTokens === right.estimatedContextCostTokens &&
      left.workspaceRelativePath === right.workspaceRelativePath &&
      left.startLine === right.startLine &&
      left.endLine === right.endLine &&
      left.wasDirty === right.wasDirty
    );
  }

  private assertSessionId(value: string): void {
    if (!sessionIdPattern.test(value)) {throw new Error("Invalid session identifier.");}
  }

  private assertAttachmentId(value: string): void {
    if (!attachmentIdPattern.test(value)) {throw new Error("Invalid attachment identifier.");}
  }

  private hash(data: Uint8Array): string {
    return createHash("sha256").update(data).digest("hex");
  }

  private isErrorCode(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error &&
      (error as NodeJS.ErrnoException).code === code;
  }
}
