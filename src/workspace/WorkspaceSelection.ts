import * as vscode from "vscode";

export class WorkspaceSelection {
  current?: vscode.WorkspaceFolder;

  constructor(private readonly getPreviousWorkspace: () => string | undefined) {}

  async selectTrusted(): Promise<vscode.WorkspaceFolder> {
    if (!vscode.workspace.isTrusted) {
      throw new Error(
        "Agent mode requires a trusted workspace. Trust it using VS Code's Workspace Trust controls, then retry.",
      );
    }
    const existing = this.current;
    if (
      existing &&
      vscode.workspace.workspaceFolders?.some(
        (folder) => folder.uri.toString() === existing.uri.toString(),
      )
    ) {
      return existing;
    }
    const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
    if (workspaceFolders.length === 0) {
      throw new Error(
        "No workspace folder is open in this VS Code window. Use File > Open Folder, then retry Agent mode.",
      );
    }
    const folder =
      workspaceFolders.length === 1
        ? workspaceFolders[0]
        : await vscode.window.showWorkspaceFolderPick({
            placeHolder: "Choose the workspace folder Agent mode may access",
          });
    if (!folder) {
      throw new Error(
        "Choose a workspace folder in the picker to use Agent mode.",
      );
    }
    if (folder.uri.scheme !== "file") {
      throw new Error("Agent mode only supports local file-system workspaces.");
    }
    const previousWorkspace = this.getPreviousWorkspace();
    if (previousWorkspace && previousWorkspace !== folder.uri.toString()) {
      const decision = await vscode.window.showWarningMessage(
        "This Agent session contains history from another workspace. Its old tool results will be excluded from this request. Continue in the selected workspace?",
        { modal: true },
        "Continue in workspace",
      );
      if (decision !== "Continue in workspace") {
        throw new Error(
          "Agent request cancelled; confirm the workspace change before continuing.",
        );
      }
    }
    this.current = folder;
    return folder;
  }
}
