import { mkdir } from "node:fs/promises";
import * as vscode from "vscode";
import type { ExtensionResponse } from "../../shared/protocol/types/response.types";
import type { SessionStorageInfo } from "../../shared/types/session.types";
import {
  canonicalizeExistingStorageDirectory,
  resolveSessionStorageLocation,
} from "../utilities/sessionStorageLocation";
import type { SessionLifecycle } from "./SessionLifecycle";
import type { SessionPersistence } from "./SessionPersistence";
import { SessionStore } from "./SessionStore";

interface SessionStorageDependencies {
  sessions: SessionLifecycle<vscode.WebviewView>;
  persistence: SessionPersistence;
  hasActiveWork(): boolean;
  waitForActiveRequests(): Promise<void>;
  resetAgentWorkspace(): void;
  getCurrentView(): vscode.WebviewView | undefined;
  post(view: vscode.WebviewView, message: ExtensionResponse): Promise<boolean>;
  postState(view: vscode.WebviewView): Promise<void>;
  errorMessage(error: unknown): string;
}

export class SessionStorageCoordinator {
  private sessionStore: SessionStore;
  private storageInfo: SessionStorageInfo;
  private storageConfiguredPath = "";
  private storageChangeInProgress = false;
  private externalStorageHandling = false;
  private disposed = false;
  private readonly configurationListener: vscode.Disposable;

  constructor(
    private readonly globalStoragePath: string,
    private readonly storagePathOverride: string | undefined,
    private readonly dependencies: SessionStorageDependencies,
  ) {
    this.sessionStore = new SessionStore(globalStoragePath);
    this.storageInfo = { path: globalStoragePath, isDefault: true, available: false };
    this.configurationListener = vscode.workspace.onDidChangeConfiguration(
      (event) => {
        if (
          this.disposed ||
          this.storageChangeInProgress ||
          !event.affectsConfiguration("localAI.sessions.storagePath")
        ) {
          return;
        }
        const configuredPath = this.readGlobalStorageSetting();
        if (configuredPath === this.storageConfiguredPath) {
          return;
        }
        void this.handleExternalStorageSettingChange(configuredPath).catch(
          (error: unknown) => {
            console.error(
              "Unable to apply the changed global session storage setting.",
              error,
            );
          },
        );
      },
    );
  }

  get store(): SessionStore {
    return this.sessionStore;
  }

  get info(): SessionStorageInfo {
    return this.storageInfo;
  }

  get ready(): boolean {
    return this.storageInfo.available;
  }

  get changing(): boolean {
    return this.storageChangeInProgress;
  }

  dispose(): void {
    this.disposed = true;
    this.configurationListener.dispose();
  }

  async initialize(): Promise<void> {
    this.storageConfiguredPath = this.readGlobalStorageSetting();
    let location: ReturnType<typeof resolveSessionStorageLocation>;
    try {
      location = resolveSessionStorageLocation(
        this.storageConfiguredPath,
        this.globalStoragePath,
      );
      if (location.isDefault) {
        await mkdir(location.path, { recursive: true, mode: 0o700 });
      }
      const canonicalPath = await canonicalizeExistingStorageDirectory(
        location.path,
      );
      location = { ...location, path: canonicalPath };
      this.sessionStore = new SessionStore(canonicalPath);
      const index = await this.sessionStore.initialize();
      this.storageInfo = {
        path: canonicalPath,
        isDefault: location.isDefault,
        available: true,
      };
      await this.dependencies.sessions.restoreSessionFromIndex(index);
    } catch (error) {
      this.storageInfo = {
        path: this.storageConfiguredPath || this.globalStoragePath,
        isDefault: !this.storageConfiguredPath,
        available: false,
        error: this.dependencies.errorMessage(error),
      };
      console.error(
        "Session storage is unavailable; no fallback directory will be used.",
        error,
      );
    }
  }

  private readGlobalStorageSetting(): string {
    if (this.storagePathOverride !== undefined) {
      return this.storagePathOverride;
    }
    const inspected = vscode.workspace
      .getConfiguration("localAI.sessions")
      .inspect<string>("storagePath");
    return typeof inspected?.globalValue === "string"
      ? inspected.globalValue
      : "";
  }

  async browseSessionStorage(view: vscode.WebviewView): Promise<void> {
    try {
      const selection = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        ...(this.storageInfo.available
          ? { defaultUri: vscode.Uri.file(this.storageInfo.path) }
          : {}),
        openLabel: "Select session storage directory",
      });
      if (!selection?.[0]) {
        return;
      }
      await this.dependencies.post(view, {
        type: "sessionStoragePathSelected",
        path: selection[0].fsPath,
      });
    } catch (error) {
      await this.dependencies.post(view, {
        type: "sessionStorageOperation",
        state: "failed",
        message: `Directory selection failed: ${this.dependencies.errorMessage(error)}`,
      });
    }
  }

  async openSessionStorage(view: vscode.WebviewView): Promise<void> {
    try {
      if (!this.storageInfo.available) {
        throw new Error(this.storageUnavailableMessage());
      }
      const opened = await vscode.env.openExternal(
        vscode.Uri.file(this.storageInfo.path),
      );
      if (!opened) {
        throw new Error("VS Code could not open the session storage folder.");
      }
    } catch (error) {
      await this.dependencies.post(view, {
        type: "sessionStorageOperation",
        state: "failed",
        message: this.dependencies.errorMessage(error),
      });
    }
  }

  async changeSessionStorage(
    view: vscode.WebviewView,
    isDefault: boolean,
    requestedPath: string,
  ): Promise<void> {
    if (this.storageChangeInProgress) {
      await this.dependencies.post(view, {
        type: "sessionStorageOperation",
        state: "progress",
        message: "Another session storage operation is already running.",
      });
      return;
    }
    this.storageChangeInProgress = true;
    await this.dependencies.post(view, {
      type: "sessionStorageOperation",
      state: "started",
      message: "Validating the selected storage location…",
    });
    try {
      const result = await this.performSessionStorageChange(
        view,
        isDefault,
        requestedPath,
      );
      if (!result.applied) {
        await this.dependencies.post(view, {
          type: "sessionStorageOperation",
          state: "cancelled",
          message:
            "Storage changes were cancelled. Your selection is unchanged.",
        });
        return;
      }
      await this.dependencies.post(view, {
        type: "sessionStorageOperation",
        state: "succeeded",
        message:
          `Session storage is active at ${this.storageInfo.path}` +
          (result.warning ? ` ${result.warning}` : ""),
        info: this.storageInfo,
      });
    } catch (error) {
      const message = this.dependencies.errorMessage(error);
      console.error(
        "Unable to apply the selected session storage location.",
        error,
      );
      await this.dependencies.post(view, {
        type: "sessionStorageOperation",
        state: "failed",
        message,
      });
    } finally {
      this.storageChangeInProgress = false;
    }
  }

  private async performSessionStorageChange(
    view: vscode.WebviewView,
    isDefault: boolean,
    requestedPath: string,
  ): Promise<{ applied: boolean; warning?: string }> {
    if (this.dependencies.hasActiveWork()) {
      throw new Error(
        "Finish or stop active inference and resolve pending approvals before changing session storage.",
      );
    }
    if (this.ready) {
      await this.dependencies.persistence.flush();
    }

    const requestedStoragePath = isDefault ? "" : requestedPath.trim();
    if (!isDefault && !requestedStoragePath) {
      throw new Error("Choose an absolute local directory first.");
    }

    let location = resolveSessionStorageLocation(
      requestedStoragePath,
      this.globalStoragePath,
    );
    if (location.isDefault) {
      await mkdir(location.path, { recursive: true, mode: 0o700 });
    }
    const canonicalPath = await canonicalizeExistingStorageDirectory(
      location.path,
    );
    location = { ...location, path: canonicalPath };
    const configuredPath = location.isDefault ? "" : canonicalPath;

    if (
      this.ready &&
      location.path === this.storageInfo.path &&
      location.isDefault === this.storageInfo.isDefault
    ) {
      if (configuredPath !== this.storageConfiguredPath) {
        await this.sessionStore.commitStorageSwitchWithoutMigration(
          async () => {
            await this.writeGlobalStoragePath(configuredPath, isDefault);
          },
        );
      }
      await this.dependencies.sessions.refreshSessionSummaries();
      await this.dependencies.sessions.postSessions(view);
      await this.dependencies.postState(view);
      return { applied: true };
    }

    const destination = new SessionStore(location.path);
    await destination.initialize();

    const choices = [
      {
        label: "Move existing sessions",
        description: "Copy and verify them, then remove the originals.",
        action: "move",
      },
      {
        label: "Copy existing sessions",
        description: "Keep the originals in the current directory.",
        action: "copy",
      },
      {
        label: "Use the new directory without migrating existing sessions",
        description: "Leave existing sessions in their current directory.",
        action: "none",
      },
      { label: "Cancel", action: "cancel" },
    ] as const;
    const availableChoices = this.ready
      ? choices
      : choices.filter(
          (choice) => choice.action === "none" || choice.action === "cancel",
        );
    await this.dependencies.post(view, {
      type: "sessionStorageOperation",
      state: "progress",
      message:
        "Choose whether to move, copy, or leave existing sessions in place.",
    });
    const selected = await vscode.window.showQuickPick(availableChoices, {
      placeHolder: "Choose how to change the session storage directory",
      ignoreFocusOut: true,
    });
    if (!selected || selected.action === "cancel") {
      return { applied: false };
    }
    await this.dependencies.post(view, {
      type: "sessionStorageOperation",
      state: "progress",
      message: "Applying the selected storage and migration option…",
    });

    const previousStore = this.sessionStore;
    const previousPreferences = { ...this.dependencies.sessions.current.preferences };
    const previousStorageInfo = this.storageInfo;
    const previousConfiguredPath = this.storageConfiguredPath;
    const previousLease = this.dependencies.persistence.lease;
    await previousStore.releaseSessionLock(previousLease);
    this.dependencies.persistence.lease = undefined;

    let settingCommitted = false;
    let destinationIndex:
      | Awaited<ReturnType<SessionStore["initialize"]>>
      | undefined;
    const commitStoragePath = async () => {
      destinationIndex = await destination.initialize();
      await this.writeGlobalStoragePath(configuredPath, isDefault);
      settingCommitted = true;
    };
    try {
      let migration: { copied: number; originalCleanupErrors: string[] } = {
        copied: 0,
        originalCleanupErrors: [],
      };
      if (selected.action !== "none" && this.ready) {
        migration = await previousStore.migrateSessionsTo(
          destination,
          commitStoragePath,
          selected.action === "move",
        );
      } else if (selected.action === "none" && this.ready) {
        await previousStore.commitStorageSwitchWithoutMigration(
          commitStoragePath,
        );
      } else {
        await commitStoragePath();
      }

      this.sessionStore = destination;
      this.storageConfiguredPath = configuredPath;
      this.storageInfo = {
        path: location.path,
        isDefault: location.isDefault,
        available: true,
      };
      this.dependencies.resetAgentWorkspace();
      this.dependencies.sessions.reset(previousPreferences);
      await this.dependencies.sessions.restoreSessionFromIndex(
        destinationIndex ?? (await destination.initialize()),
        previousPreferences,
      );
      await this.dependencies.sessions.refreshSessionSummaries();
      await this.dependencies.sessions.postSessions(view);
      await this.dependencies.postState(view);
      const warning =
        migration.originalCleanupErrors.length > 0
          ? `Some original session files could not be removed: ${migration.originalCleanupErrors.join("; ")}`
          : undefined;
      return { applied: true, ...(warning ? { warning } : {}) };
    } catch (error) {
      if (!settingCommitted) {
        this.sessionStore = previousStore;
        this.storageInfo = previousStorageInfo;
        this.storageConfiguredPath = previousConfiguredPath;
        if (previousStorageInfo.available && previousLease) {
          this.dependencies.persistence.lease = await previousStore.acquireSessionLock(
            this.dependencies.sessions.current.id,
          );
          if (!this.dependencies.persistence.lease) {
            this.dependencies.sessions.current.readOnly = true;
          }
        }
      } else {
        this.sessionStore = destination;
        this.storageConfiguredPath = configuredPath;
        this.storageInfo = {
          path: location.path,
          isDefault: location.isDefault,
          available: false,
          error: this.dependencies.errorMessage(error),
        };
        await this.dependencies.post(view, {
          type: "sessionStorageInfo",
          info: this.storageInfo,
        });
        await this.dependencies.postState(view);
      }
      throw error;
    }
  }

  private async writeGlobalStoragePath(
    configuredPath: string,
    isDefault: boolean,
  ): Promise<void> {
    await vscode.workspace
      .getConfiguration("localAI.sessions")
      .update(
        "storagePath",
        isDefault ? undefined : configuredPath,
        vscode.ConfigurationTarget.Global,
      );
    this.storageConfiguredPath = configuredPath;
  }

  private async handleExternalStorageSettingChange(
    requestedPath: string,
  ): Promise<void> {
    if (
      this.storageChangeInProgress ||
      this.externalStorageHandling ||
      requestedPath === this.storageConfiguredPath
    ) {
      return;
    }
    this.externalStorageHandling = true;
    try {
      await this.processExternalStorageSettingChange(requestedPath);
    } finally {
      this.externalStorageHandling = false;
      const latestPath = this.readGlobalStorageSetting();
      if (
        !this.disposed &&
        !this.storageChangeInProgress &&
        latestPath !== this.storageConfiguredPath
      ) {
        void this.handleExternalStorageSettingChange(latestPath).catch(
          (error: unknown) =>
            console.error(
              "Unable to apply the latest global session storage setting.",
              error,
            ),
        );
      }
    }
  }

  private async processExternalStorageSettingChange(
    requestedPath: string,
  ): Promise<void> {
    if (await this.sessionStore.isMigrationInProgress()) {
      let completed = false;
      for (let attempt = 0; attempt < 1200; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (!(await this.sessionStore.isMigrationInProgress())) {
          completed = true;
          break;
        }
      }
      if (!completed) {
        await vscode.window.showErrorMessage(
          "Session storage migration is still running. Reopen the Local AI Chat settings after it completes.",
        );
        return;
      }
      if (this.readGlobalStorageSetting() !== requestedPath) {
        return;
      }
      await this.followGlobalStoragePath(requestedPath);
      return;
    }

    if (this.readGlobalStorageSetting() !== requestedPath) {
      return;
    }
    await this.followGlobalStoragePath(requestedPath);
  }

  private async followGlobalStoragePath(configuredPath: string): Promise<void> {
    if (this.storageChangeInProgress) {
      return;
    }
    this.storageChangeInProgress = true;
    try {
      await this.applyGlobalStoragePath(configuredPath);
    } finally {
      this.storageChangeInProgress = false;
    }
  }

  private async applyGlobalStoragePath(configuredPath: string): Promise<void> {
    await this.dependencies.waitForActiveRequests();
    if (this.ready) {
      await this.dependencies.persistence.flush();
    }
    await this.sessionStore.releaseSessionLock(this.dependencies.persistence.lease);
    this.dependencies.persistence.lease = undefined;

    try {
      const location = resolveSessionStorageLocation(
        configuredPath,
        this.globalStoragePath,
      );
      if (location.isDefault) {
        await mkdir(location.path, { recursive: true, mode: 0o700 });
      }
      const canonicalPath = await canonicalizeExistingStorageDirectory(
        location.path,
      );
      const nextStore = new SessionStore(canonicalPath);
      const index = await nextStore.initialize();
      this.sessionStore = nextStore;
      this.storageConfiguredPath = configuredPath;
      this.storageInfo = {
        path: canonicalPath,
        isDefault: location.isDefault,
        available: true,
      };
      this.dependencies.sessions.reset();
      await this.dependencies.sessions.restoreSessionFromIndex(index);
      await this.dependencies.sessions.refreshSessionSummaries();
    } catch (error) {
      this.storageConfiguredPath = configuredPath;
      this.storageInfo = {
        path: configuredPath || this.globalStoragePath,
        isDefault: !configuredPath,
        available: false,
        error: this.dependencies.errorMessage(error),
      };
      this.dependencies.sessions.reset();
      console.error(
        "The configured global session storage is unavailable.",
        error,
      );
    }
    const view = this.dependencies.getCurrentView();
    if (view) {
      await this.dependencies.post(view, {
        type: "sessionStorageInfo",
        info: this.storageInfo,
      });
      await this.dependencies.postState(view);
    }
  }

  storageUnavailableMessage(): string {
    return this.storageInfo.error
      ? `Session storage is unavailable at "${this.storageInfo.path}": ${this.storageInfo.error}. Choose another directory or retry after it becomes available.`
      : "Session storage is unavailable. Choose another directory or retry after it becomes available.";
  }
}
