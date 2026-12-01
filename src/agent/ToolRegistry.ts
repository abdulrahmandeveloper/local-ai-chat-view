import { randomUUID } from "node:crypto";
import {
  AgentToolStatus,
  OllamaToolDefinition,
  ToolCall,
} from "../chat/types";
import {
  PreparedWorkspaceChange,
  WorkspaceOperation,
  WorkspaceService,
} from "../services/WorkspaceService";

export interface ToolApprovalRequest {
  approvalId: string;
  toolName: string;
  targetPath: string;
  operation: string;
  diff: string;
  iteration: number;
}

export interface ToolExecutionResult {
  toolName: string;
  targetPath: string;
  result: string;
  approved: boolean | null;
}

export type ApprovalHandler = (
  approval: ToolApprovalRequest,
) => Promise<boolean>;

const stringProperty = (description: string) => ({
  type: "string" as const,
  description,
});

export class ToolRegistry {
  readonly definitions: OllamaToolDefinition[] = [
    this.definition("list_directory", "List entries in a workspace-relative directory.", {
      path: stringProperty("Relative directory path; empty string means workspace root."),
    }, ["path"]),
    this.definition("read_file", "Read a bounded UTF-8 text file.", {
      path: stringProperty("Workspace-relative file path."),
    }, ["path"]),
    this.definition("search_files", "Find workspace-relative file paths matching a glob pattern.", {
      pattern: stringProperty("Workspace-relative glob, for example src/**/*.ts."),
    }, ["pattern"]),
    this.definition("create_directory", "Propose creating a workspace-relative directory.", {
      path: stringProperty("Workspace-relative directory path."),
    }, ["path"]),
    this.definition("create_file", "Propose creating a new file without overwriting.", {
      path: stringProperty("Workspace-relative file path."),
      content: stringProperty("Complete UTF-8 text contents for the new file."),
    }, ["path", "content"]),
    this.definition("edit_file", "Propose replacing one exact, unique text match in a file.", {
      path: stringProperty("Workspace-relative file path."),
      oldText: stringProperty("Exact existing text; it must occur exactly once."),
      newText: stringProperty("Replacement text."),
    }, ["path", "oldText", "newText"]),
  ];

  constructor(private readonly workspace: WorkspaceService) {}

  async execute(
    call: ToolCall,
    status: Pick<AgentToolStatus, "iteration">,
    signal: AbortSignal,
    requestApproval: ApprovalHandler,
  ): Promise<ToolExecutionResult> {
    if (signal.aborted) {
      throw new Error("Agent cancelled.");
    }
    const name = call.function.name;
    const args = this.validateArguments(name, call.function.arguments);
    if (name === "list_directory") {
      return this.result(name, args.path, await this.workspace.listDirectory(args.path));
    }
    if (name === "read_file") {
      return this.result(name, args.path, await this.workspace.readFile(args.path));
    }
    if (name === "search_files") {
      return this.result(name, args.pattern, await this.workspace.searchFiles(args.pattern));
    }

    const operation = this.toOperation(name, args);
    const change = await this.workspace.prepareModification(operation);
    if (signal.aborted) {
      throw new Error("Agent cancelled.");
    }
    const approved = await requestApproval({
      approvalId: randomUUID(),
      toolName: name,
      targetPath: change.operation.path,
      operation: this.describe(operation),
      diff: change.diff,
      iteration: status.iteration,
    });
    if (signal.aborted) {
      throw new Error("Agent cancelled.");
    }
    if (!approved) {
      return {
        toolName: name,
        targetPath: change.operation.path,
        result: "User rejected this operation. No workspace changes were made.",
        approved: false,
      };
    }
    const result = await this.workspace.applyModification(change, signal);
    return {
      toolName: name,
      targetPath: change.operation.path,
      result,
      approved: true,
    };
  }

  private validateArguments(
    name: string,
    value: Record<string, unknown>,
  ): Record<string, string> {
    const allowed: Record<string, string[]> = {
      list_directory: ["path"],
      read_file: ["path"],
      search_files: ["pattern"],
      create_directory: ["path"],
      create_file: ["path", "content"],
      edit_file: ["path", "oldText", "newText"],
    };
    const keys = allowed[name];
    if (!keys) {
      throw new Error(`Unknown tool: ${name}`);
    }
    if (
      Object.keys(value).some((key) => !keys.includes(key)) ||
      keys.some((key) => typeof value[key] !== "string")
    ) {
      throw new Error(`Invalid arguments for ${name}.`);
    }
    const args: Record<string, string> = {};
    for (const key of keys) {
      const item = value[key];
      if (typeof item !== "string") {
        throw new Error(`Argument ${key} for ${name} must be a string.`);
      }
      args[key] = item;
    }
    if (name !== "list_directory" && args.path === "") {
      throw new Error(`Argument path for ${name} must not be empty.`);
    }
    if (name === "edit_file" && args.oldText === "") {
      throw new Error("oldText must not be empty.");
    }
    return args;
  }

  private toOperation(
    name: string,
    args: Record<string, string>,
  ): WorkspaceOperation {
    if (name === "create_directory") {
      return { kind: "createDirectory", path: args.path };
    }
    if (name === "create_file") {
      return {
        kind: "createFile",
        path: args.path,
        content: args.content,
      };
    }
    if (name === "edit_file") {
      return {
        kind: "editFile",
        path: args.path,
        oldText: args.oldText,
        newText: args.newText,
      };
    }
    throw new Error(`Unknown modification tool: ${name}`);
  }

  private describe(operation: WorkspaceOperation): string {
    if (operation.kind === "createDirectory") {
      return "Create directory";
    }
    if (operation.kind === "createFile") {
      return "Create new file";
    }
    return "Edit file";
  }

  private result(
    toolName: string,
    targetPath: string,
    result: string,
  ): ToolExecutionResult {
    return { toolName, targetPath, result, approved: null };
  }

  private definition(
    name: string,
    description: string,
    properties: Record<string, { type: "string"; description: string }>,
    required: string[],
  ): OllamaToolDefinition {
    return {
      type: "function",
      function: {
        name,
        description,
        parameters: {
          type: "object",
          properties,
          required,
          additionalProperties: false,
        },
      },
    };
  }
}
