import { realpathSync } from "node:fs";
import { lstat as lstatAsync, realpath as realpathAsync } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { MAX_ATTACHMENT_BYTES } from "../attachments/constants/limits.constants";

export interface WorkspaceOperation {
  kind: "createDirectory" | "createFile" | "editFile";
  path: string;
  content?: string;
  oldText?: string;
  newText?: string;
}

export interface PreparedWorkspaceChange {
  operation: WorkspaceOperation;
  uri: vscode.Uri;
  before: string;
  after: string;
  diff: string;
  exists: boolean;
}

const MAX_FILE_BYTES = 256 * 1024;
const MAX_DIRECTORY_ENTRIES = 100;
const MAX_SEARCH_RESULTS = 100;
const MAX_CODE_SEARCH_FILES = 200;
const MAX_CODE_SEARCH_RESULTS = 40;
const MAX_CODE_SEARCH_BYTES = 8 * 1024 * 1024;
const MAX_CODE_SEARCH_OUTPUT = 12000;
const MAX_AGENT_READ_LINES = 200;
const MAX_AGENT_READ_CHARS = 12000;
const SENSITIVE_SEGMENTS = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".kube",
  ".docker",
  ".terraform",
  ".pki",
]);

export class WorkspaceService {
  private readonly rootPath: string;
  private readonly rootUri: vscode.Uri;
  private readonly excludedStorageRoot?: string;

  constructor(
    private readonly folder: vscode.WorkspaceFolder,
    excludedStorageRoot?: string,
  ) {
    if (folder.uri.scheme !== "file") {
      throw new Error("Agent mode requires a local file-system workspace.");
    }
    this.rootPath = realpathSync(path.resolve(folder.uri.fsPath));
    this.rootUri = vscode.Uri.file(this.rootPath);
    this.excludedStorageRoot = excludedStorageRoot
      ? path.resolve(excludedStorageRoot)
      : undefined;
  }

  async listDirectory(relativePath: string): Promise<string> {
    const uri = await this.resolvePath(relativePath, true);
    const entries = await vscode.workspace.fs.readDirectory(uri);
    const visibleEntries = entries
      .filter(([name]) => {
        const childPath = path.posix.join(relativePath, name);
        return !this.isSensitivePath(childPath) &&
          !this.isExcludedStoragePath(childPath);
      })
      .slice(0, MAX_DIRECTORY_ENTRIES);
    const lines = visibleEntries
      .map(([name, type]) => {
        const suffix =
          type & vscode.FileType.Directory
            ? "/"
            : type & vscode.FileType.SymbolicLink
              ? " (symlink blocked)"
              : "";
        return `${name}${suffix}`;
      });
    if (entries.length > MAX_DIRECTORY_ENTRIES) {
      lines.push(`... directory listing truncated at ${MAX_DIRECTORY_ENTRIES} entries.`);
    }
    return lines.join("\n");
  }

  async readFile(relativePath: string): Promise<string> {
    const uri = await this.resolvePath(relativePath, true);
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.type & vscode.FileType.Directory) {
      throw new Error("The requested path is a directory, not a file.");
    }
    if (stat.size > MAX_FILE_BYTES) {
      throw new Error(`File exceeds the ${MAX_FILE_BYTES}-byte read limit.`);
    }
    const document = await vscode.workspace.openTextDocument(uri);
    const text = document.getText();
    if (text.includes("\0")) {
      throw new Error("Binary files cannot be read by Agent mode.");
    }
    if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) {
      throw new Error(`File exceeds the ${MAX_FILE_BYTES}-byte read limit.`);
    }
    return text;
  }

  async readFileForAgent(
    relativePath: string,
    startLine?: number,
    endLine?: number,
  ): Promise<string> {
    if ((startLine === undefined) !== (endLine === undefined)) {
      throw new Error("Specify both startLine and endLine for a ranged file read.");
    }
    if (
      startLine !== undefined &&
      endLine !== undefined &&
      (startLine < 1 ||
        endLine < startLine ||
        endLine - startLine >= MAX_AGENT_READ_LINES)
    ) {
      throw new Error(`Line ranges must span between 1 and ${MAX_AGENT_READ_LINES} lines.`);
    }
    const text = await this.readFile(relativePath);
    const lines = text.split(/\r?\n/);
    const firstLine = startLine ?? 1;
    const lastLine = Math.min(endLine ?? MAX_AGENT_READ_LINES, lines.length);
    const selected = lines
      .slice(firstLine - 1, lastLine)
      .map((line, index) => `${firstLine + index}: ${line}`);
    let result = selected.join("\n");
    if (startLine === undefined && lines.length > MAX_AGENT_READ_LINES) {
      result += `\n… file output limited to the first ${MAX_AGENT_READ_LINES} lines; request a startLine/endLine range for more.`;
    }
    if (result.length > MAX_AGENT_READ_CHARS) {
      result = `${result.slice(0, MAX_AGENT_READ_CHARS)}\n… output truncated; request a narrower line range.`;
    }
    return result;
  }

  async readAttachmentFile(relativePath: string): Promise<Uint8Array> {
    const uri = await this.resolvePath(relativePath, true);
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.type & vscode.FileType.Directory) {
      throw new Error("The requested attachment is a directory.");
    }
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachment exceeds the ${MAX_ATTACHMENT_BYTES}-byte limit.`);
    }
    const bytes = await vscode.workspace.fs.readFile(uri);
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachment exceeds the ${MAX_ATTACHMENT_BYTES}-byte limit.`);
    }
    return bytes;
  }

  async readAttachmentFolderTree(
    relativePath: string,
    maxDepth = 3,
    maxEntries = 200,
  ): Promise<string> {
    const root = await this.resolvePath(relativePath, true);
    const rootStat = await vscode.workspace.fs.stat(root);
    if (!(rootStat.type & vscode.FileType.Directory)) {
      throw new Error("The selected attachment is not a directory.");
    }
    const lines: string[] = [];
    let remaining = maxEntries;
    const visit = async (uri: vscode.Uri, prefix: string, depth: number): Promise<void> => {
      if (remaining <= 0) {return;}
      const entries = await vscode.workspace.fs.readDirectory(uri);
      for (const [name, type] of entries) {
        if (remaining <= 0) {break;}
        const childPath = path.posix.join(prefix, name);
        const selectedPath = path.posix.join(relativePath, childPath);
        if (
          isSensitiveWorkspacePath(selectedPath) ||
          this.isExcludedAttachmentPath(selectedPath) ||
          (type & vscode.FileType.SymbolicLink)
        ) {
          continue;
        }
        remaining -= 1;
        const isDirectory = Boolean(type & vscode.FileType.Directory);
        lines.push(`${"  ".repeat(depth)}${name}${isDirectory ? "/" : ""}`);
        if (isDirectory && depth < maxDepth) {
          const child = vscode.Uri.joinPath(uri, name);
          await this.resolvePath(path.posix.join(relativePath, childPath), true);
          await visit(child, childPath, depth + 1);
        }
      }
    };
    await visit(root, "", 0);
    if (remaining <= 0) {
      lines.push(`... folder listing truncated at ${maxEntries} entries.`);
    }
    return lines.join("\n");
  }

  async findAttachmentCandidates(query: string): Promise<
    Array<{ path: string; kind: "file" | "folder" }>
  > {
    const normalized = query.trim().replace(/[\\?*{}[\]]/g, "");
    if (normalized.length > 100 || query.includes("\0")) {
      throw new Error("Attachment search is limited to 100 characters.");
    }
    const pattern = normalized
      ? `{**/*${normalized}*/**,**/*${normalized}*}`
      : "**/*";
    const matches = await vscode.workspace.findFiles(
      new vscode.RelativePattern(this.rootUri, pattern),
      this.attachmentExcludeGlob(),
      100,
    );
    const candidates = new Map<string, "file" | "folder">();
    for (const uri of matches) {
      const relativePath = path.relative(this.rootPath, uri.fsPath).split(path.sep).join("/");
      if (
        isSensitiveWorkspacePath(relativePath) ||
        this.isExcludedStoragePath(relativePath)
      ) {continue;}
      try {
        await this.resolvePath(relativePath, true);
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message.includes("Symbolic links are blocked") ||
            error.message.includes("sensitive workspace paths") ||
            error.message.includes("does not exist"))
        ) {
          continue;
        }
        throw error;
      }
      candidates.set(relativePath, "file");
      let parent = path.posix.dirname(relativePath);
      while (parent !== "." && parent !== "/") {
        if (!isSensitiveWorkspacePath(parent)) {candidates.set(parent, "folder");}
        parent = path.posix.dirname(parent);
      }
    }
    return [...candidates.entries()]
      .filter(([candidate]) => candidate.toLowerCase().includes(normalized.toLowerCase()))
      .slice(0, 60)
      .map(([candidate, kind]) => ({ path: candidate, kind }));
  }

  async searchFiles(pattern: string): Promise<string> {
    this.validateSearchPattern(pattern);
    const matches = await vscode.workspace.findFiles(
      new vscode.RelativePattern(this.rootUri, pattern),
      "**/{.git,.ssh,.aws,.azure,.gnupg}/**",
      MAX_SEARCH_RESULTS + 1,
    );
    const safePaths: string[] = [];
    for (const uri of matches) {
      const relative = path.relative(this.rootPath, uri.fsPath);
      if (this.isSensitivePath(relative) || this.isExcludedStoragePath(relative)) {
        continue;
      }
      try {
        await this.resolvePath(relative, true);
        safePaths.push(relative.split(path.sep).join("/"));
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message.includes("Symbolic links are blocked") ||
            error.message.includes("sensitive workspace paths"))
        ) {
          continue;
        }
        throw error;
      }
      if (safePaths.length >= MAX_SEARCH_RESULTS) {
        break;
      }
    }
    if (safePaths.length === 0) {
      return "No matching files found.";
    }
    if (matches.length > MAX_SEARCH_RESULTS || safePaths.length === MAX_SEARCH_RESULTS) {
      safePaths.push(`... search results truncated at ${MAX_SEARCH_RESULTS} paths.`);
    }
    return safePaths.join("\n");
  }

  async searchCode(
    query: string,
    filePattern = "**/*",
    maximumResults = 20,
    signal?: AbortSignal,
  ): Promise<string> {
    const literal = query.trim();
    if (!literal || literal.length > 200 || literal.includes("\0")) {
      throw new Error("Code search query must contain 1–200 characters.");
    }
    this.validateSearchPattern(filePattern);
    if (!Number.isInteger(maximumResults) || maximumResults < 1 || maximumResults > 40) {
      throw new Error("Code search result limit must be between 1 and 40.");
    }
    this.throwIfCancelled(signal);
    const cancellation = new vscode.CancellationTokenSource();
    const cancelSearch = (): void => cancellation.cancel();
    signal?.addEventListener("abort", cancelSearch, { once: true });
    if (signal?.aborted) {cancellation.cancel();}

    try {
      const matches = await vscode.workspace.findFiles(
        new vscode.RelativePattern(this.rootUri, filePattern),
        this.attachmentExcludeGlob(),
        MAX_CODE_SEARCH_FILES,
        cancellation.token,
      );
      const results: string[] = [];
      let totalBytes = 0;
      let outputLength = 0;
      for (const uri of matches) {
        this.throwIfCancelled(signal);
        const relativePath = path.relative(this.rootPath, uri.fsPath);
        if (this.isSensitivePath(relativePath) || this.isExcludedStoragePath(relativePath)) {
          continue;
        }
        let safeUri: vscode.Uri;
        try {
          safeUri = await this.resolvePath(relativePath, true);
        } catch (error) {
          if (
            error instanceof Error &&
            (error.message.includes("Symbolic links are blocked") ||
              error.message.includes("sensitive workspace paths") ||
              error.message.includes("session storage") ||
              error.message.includes("does not exist"))
          ) {
            continue;
          }
          throw error;
        }
        const info = await vscode.workspace.fs.stat(safeUri);
        if (
          info.type & vscode.FileType.Directory ||
          info.size > MAX_FILE_BYTES ||
          totalBytes + info.size > MAX_CODE_SEARCH_BYTES
        ) {
          continue;
        }
        const bytes = await vscode.workspace.fs.readFile(safeUri);
        totalBytes += bytes.byteLength;
        if (bytes.includes(0)) {continue;}
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          continue;
        }
        const lines = text.split(/\r?\n/);
        const normalizedPath = relativePath.split(path.sep).join("/");
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index];
          const matchIndex = line.indexOf(literal);
          if (matchIndex < 0) {continue;}
          const start = Math.max(0, matchIndex - 60);
          const end = Math.min(line.length, matchIndex + literal.length + 100);
          const excerpt =
            `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
          const result = `${normalizedPath}:${index + 1}: ${excerpt}`;
          if (outputLength + result.length + 1 > MAX_CODE_SEARCH_OUTPUT) {
            results.push("… code search output truncated at the configured character limit.");
            return results.join("\n");
          }
          results.push(result);
          outputLength += result.length + 1;
          if (results.length >= maximumResults) {
            results.push(`… results limited to ${maximumResults} matches.`);
            return results.join("\n");
          }
        }
      }
      if (results.length === 0) {return "No matching code found in the bounded workspace search.";}
      return results.join("\n");
    } finally {
      signal?.removeEventListener("abort", cancelSearch);
      cancellation.dispose();
    }
  }

  async prepareModification(
    operation: WorkspaceOperation,
  ): Promise<PreparedWorkspaceChange> {
    if (this.isSensitivePath(operation.path)) {
      throw new Error("Access to sensitive workspace paths is blocked.");
    }
    if (operation.kind === "createDirectory") {
      const uri = await this.resolvePath(operation.path, false);
      if (await this.pathExists(uri.fsPath)) {
        throw new Error("Directory already exists; no changes were made.");
      }
      const parent = this.parentPath(operation.path);
      await this.resolvePath(parent === "." ? "" : parent, true);
      return {
        operation,
        uri,
        before: "",
        after: "",
        diff: `Create directory ${operation.path}/`,
        exists: false,
      };
    }

    if (operation.kind === "createFile") {
      const uri = await this.resolvePath(operation.path, false);
      if (await this.pathExists(uri.fsPath)) {
        throw new Error("File already exists; create_file never overwrites.");
      }
      const parent = this.parentPath(operation.path);
      await this.resolvePath(parent === "." ? "" : parent, true);
      const after = operation.content ?? "";
      this.checkContentSize(after);
      return {
        operation,
        uri,
        before: "",
        after,
        diff: this.makeDiff(operation.path, "", after),
        exists: false,
      };
    }

    const uri = await this.resolvePath(operation.path, true);
    const before = await this.readFile(operation.path);
    const oldText = operation.oldText ?? "";
    if (!oldText) {
      throw new Error("oldText must not be empty.");
    }
    const first = before.indexOf(oldText);
    if (first < 0 || before.indexOf(oldText, first + oldText.length) >= 0) {
      throw new Error(
        first < 0
          ? "oldText was not found; no changes were made."
          : "oldText is ambiguous because it occurs more than once.",
      );
    }
    const after =
      before.slice(0, first) +
      (operation.newText ?? "") +
      before.slice(first + oldText.length);
    this.checkContentSize(after);
    return {
      operation,
      uri,
      before,
      after,
      diff: this.makeDiff(operation.path, before, after),
      exists: true,
    };
  }

  async applyModification(
    change: PreparedWorkspaceChange,
    signal?: AbortSignal,
  ): Promise<string> {
    const { operation, uri } = change;
    this.throwIfCancelled(signal);
    if (operation.kind === "createDirectory") {
      const validated = await this.resolvePath(operation.path, false);
      if (validated.toString() !== uri.toString()) {
        throw new Error("Target path changed during approval.");
      }
      if (await this.pathExists(uri.fsPath)) {
        throw new Error("Target already exists; no changes were made.");
      }
      const parent = this.parentPath(operation.path);
      await this.resolvePath(parent === "." ? "" : parent, true);
      this.throwIfCancelled(signal);
      await vscode.workspace.fs.createDirectory(uri);
      return `Created directory ${operation.path}/`;
    }

    if (operation.kind === "createFile") {
      const validated = await this.resolvePath(operation.path, false);
      if (validated.toString() !== uri.toString()) {
        throw new Error("Target path changed during approval.");
      }
      if (await this.pathExists(uri.fsPath)) {
        throw new Error("Target already exists; no changes were made.");
      }
      const parent = path.posix.dirname(operation.path);
      await this.resolvePath(parent === "." ? "" : parent, true);
      const createEdit = new vscode.WorkspaceEdit();
      createEdit.createFile(uri, { overwrite: false, ignoreIfExists: false });
      this.throwIfCancelled(signal);
      if (!(await vscode.workspace.applyEdit(createEdit))) {
        throw new Error("VS Code could not create the approved file.");
      }
      if (change.after) {
        const document = await vscode.workspace.openTextDocument(uri);
        const contentEdit = new vscode.WorkspaceEdit();
        contentEdit.insert(uri, new vscode.Position(0, 0), change.after);
        this.throwIfCancelled(signal);
        if (!(await vscode.workspace.applyEdit(contentEdit))) {
          throw new Error("VS Code created the file but could not write its approved contents.");
        }
        await document.save();
      }
      return `Created file ${operation.path}`;
    }

    await this.resolvePath(operation.path, true);
    const currentDocument = await vscode.workspace.openTextDocument(uri);
    const currentText = currentDocument.getText();
    if (currentText !== change.before) {
      throw new Error(
        "File changed after the preview (including unsaved editor changes); review a fresh proposal.",
      );
    }
    if (!change.operation.oldText) {
      throw new Error("oldText must not be empty.");
    }
    const index = currentText.indexOf(change.operation.oldText);
    if (
      index < 0 ||
      currentText.indexOf(change.operation.oldText, index + change.operation.oldText.length) >= 0
    ) {
      throw new Error("The exact edit match changed or became ambiguous.");
    }
    this.throwIfCancelled(signal);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      uri,
      new vscode.Range(
        currentDocument.positionAt(index),
        currentDocument.positionAt(index + change.operation.oldText.length),
      ),
      change.operation.newText ?? "",
    );
    if (!(await vscode.workspace.applyEdit(edit))) {
      throw new Error("VS Code could not apply the approved edit.");
    }
    return `Edited ${operation.path} in the current document.`;
  }

  private async resolvePath(
    value: string,
    mustExist: boolean,
  ): Promise<vscode.Uri> {
    if (value.includes("\0") || path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) {
      throw new Error("Paths must be relative to the selected workspace.");
    }
    const normalized = value.replace(/\\/g, "/");
    const segments = normalized.split("/").filter((segment) => segment.length > 0);
    if (segments.some((segment) => segment === "." || segment === "..")) {
      throw new Error("Path traversal is not allowed.");
    }
    if (this.isSensitivePath(normalized)) {
      throw new Error("Access to sensitive workspace paths is blocked.");
    }
    if (this.isExcludedStoragePath(normalized)) {
      throw new Error("Access to session storage from Agent tools is blocked.");
    }
    const targetPath = path.resolve(this.rootPath, ...segments);
    const relative = path.relative(this.rootPath, targetPath);
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error("Path resolves outside the selected workspace.");
    }

    let current = this.rootPath;
    let missingParent: string | undefined;
    for (const segment of segments) {
      current = path.join(current, segment);
      try {
        const info = await lstatAsync(current);
        if (info.isSymbolicLink()) {
          throw new Error("Symbolic links are blocked in Agent mode.");
        }
      } catch (error) {
        if (this.isNodeError(error) && error.code === "ENOENT") {
          if (mustExist) {
            throw new Error("The requested workspace path does not exist.");
          }
          missingParent ??= current;
          break;
        }
        throw error;
      }
    }

    const rootRealPath = await realpathAsync(this.rootPath);
    if (rootRealPath !== this.rootPath) {
      throw new Error("The selected workspace root changed during Agent mode.");
    }
    let canonicalTarget: string;
    try {
      canonicalTarget = missingParent
        ? path.resolve(
            await realpathAsync(path.dirname(missingParent)),
            path.basename(missingParent),
            path.relative(missingParent, targetPath),
          )
        : await realpathAsync(targetPath);
    } catch (error) {
      throw new Error(
        `Unable to validate the canonical workspace path: ${this.errorMessage(error)}`,
      );
    }
    const canonicalRelative = path.relative(rootRealPath, canonicalTarget);
    if (
      canonicalRelative === ".." ||
      canonicalRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(canonicalRelative)
    ) {
      throw new Error("Canonical path resolves outside the selected workspace.");
    }
    return vscode.Uri.file(targetPath);
  }

  private isSensitivePath(value: string): boolean {
    return isSensitiveWorkspacePath(value);
  }

  private isExcludedStoragePath(value: string): boolean {
    if (!this.excludedStorageRoot) {return false;}
    const candidate = path.resolve(this.rootPath, value);
    const relative = path.relative(this.excludedStorageRoot, candidate);
    return relative === "" ||
      (!path.isAbsolute(relative) &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`));
  }

  private validateSearchPattern(pattern: string): void {
    if (
      pattern.trim().length === 0 ||
      pattern.length > 200 ||
      pattern.includes("\0") ||
      pattern.replace(/\\/g, "/").split("/").includes("..")
    ) {
      throw new Error("Search pattern must contain 1–200 characters.");
    }
    if (path.posix.isAbsolute(pattern) || path.win32.isAbsolute(pattern)) {
      throw new Error("Search pattern must be workspace-relative.");
    }
  }

  private attachmentExcludePatterns(): string[] {
    const filesExclude = vscode.workspace
      .getConfiguration("files", this.rootUri)
      .get<Record<string, boolean>>("exclude", {});
    const searchExclude = vscode.workspace
      .getConfiguration("search", this.rootUri)
      .get<Record<string, boolean>>("exclude", {});
    const configured = [...Object.entries(filesExclude), ...Object.entries(searchExclude)]
      .filter(([pattern, enabled]) =>
        enabled &&
        pattern.length > 0 &&
        pattern.length <= 256 &&
        !/[{},]/.test(pattern),
      )
      .map(([pattern]) => pattern.replace(/\\/g, "/"));
    return [
      "**/{.git,.ssh,.aws,.azure,.gnupg}/**",
      ...new Set(configured),
    ];
  }

  private attachmentExcludeGlob(): string {
    const patterns = this.attachmentExcludePatterns();
    return patterns.length === 1 ? patterns[0] : `{${patterns.join(",")}}`;
  }

  private isExcludedAttachmentPath(relativePath: string): boolean {
    const normalized = relativePath.replace(/\\/g, "/");
    const segments = normalized.split("/").filter(Boolean);
    return this.attachmentExcludePatterns().some((pattern) => {
      if (pattern.includes("{") || pattern.includes("}")) {return false;}
      const expression = pattern
        .replace(/[.+^$|()]/g, "\\$&")
        .replace(/\*\*/g, "\u0000")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]")
        .replace(/\u0000/g, ".*");
      try {
        const matcher = new RegExp(`^${expression}$`, "i");
        return matcher.test(normalized) ||
          segments.some((_, index) => matcher.test(segments.slice(index).join("/")));
      } catch {
        return false;
      }
    });
  }

  private parentPath(value: string): string {
    const parent = path.posix.dirname(value.replace(/\\/g, "/"));
    return parent === "." ? "" : parent;
  }

  private checkContentSize(text: string): void {
    if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) {
      throw new Error(`File content exceeds the ${MAX_FILE_BYTES}-byte limit.`);
    }
  }

  private async pathExists(filePath: string): Promise<boolean> {
    try {
      await lstatAsync(filePath);
      return true;
    } catch (error) {
      if (this.isNodeError(error) && error.code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  private makeDiff(name: string, before: string, after: string): string {
    if (!before) {
      return [
        `--- /dev/null`,
        `+++ b/${name}`,
        ...after.split("\n").map((line) => `+${line}`),
      ].join("\n");
    }
    const oldLines = before.split("\n");
    const newLines = after.split("\n");
    let prefix = 0;
    while (
      prefix < oldLines.length &&
      prefix < newLines.length &&
      oldLines[prefix] === newLines[prefix]
    ) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < oldLines.length - prefix &&
      suffix < newLines.length - prefix &&
      oldLines[oldLines.length - 1 - suffix] ===
        newLines[newLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const oldEnd = oldLines.length - suffix;
    const newEnd = newLines.length - suffix;
    const contextBefore = prefix > 0 ? [oldLines[prefix - 1]] : [];
    const contextAfter = suffix > 0 ? [oldLines[oldEnd]] : [];
    const output = [
      `--- a/${name}`,
      `+++ b/${name}`,
      `@@ -${Math.max(1, prefix)} +${Math.max(1, prefix)} @@`,
      ...contextBefore.map((line) => ` ${line}`),
      ...oldLines.slice(prefix, oldEnd).map((line) => `-${line}`),
      ...newLines.slice(prefix, newEnd).map((line) => `+${line}`),
      ...contextAfter.map((line) => ` ${line}`),
    ];
    return output.join("\n");
  }

  private isNodeError(error: unknown): error is NodeJS.ErrnoException {
    return error instanceof Error && "code" in error;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : "unknown error";
  }

  private throwIfCancelled(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new Error("Agent cancelled.");
    }
  }
}

export function isSensitiveWorkspacePath(value: string): boolean {
  const segments = value.replace(/\\/g, "/").split("/").filter(Boolean);
  const normalizedSegments = segments.map((segment) => segment.toLowerCase());
  const hasPath = (...expected: string[]): boolean =>
    normalizedSegments.some((_, index) =>
      expected.every((segment, offset) => normalizedSegments[index + offset] === segment),
    );
  if (
    hasPath(".config", "gh") ||
    hasPath(".config", "gcloud") ||
    hasPath(".local", "share", "keyrings")
  ) {
    return true;
  }
  return segments.some((segment) => {
    const lower = segment.toLowerCase();
    return (
      SENSITIVE_SEGMENTS.has(lower) ||
      [".npmrc", ".pypirc", ".netrc", ".htpasswd"].includes(lower) ||
      /^\.env(?:\.|$)/i.test(segment) ||
      /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|private(?:[-_]?key)|credentials?)(?:\..*)?$/i.test(
        segment,
      ) ||
      /\.(?:pem|key|p12|pfx)$/i.test(segment) ||
      /\.(?:token|secret|credentials|jks|keystore)$/i.test(segment) ||
      /^secrets?(?:\..*)?$/i.test(segment)
    );
  });
}
