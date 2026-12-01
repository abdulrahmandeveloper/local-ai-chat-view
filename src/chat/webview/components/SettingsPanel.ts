import { DEFAULT_CHAT_PREFERENCES } from "../../shared/constants/preferences.constants";
import type { ChatPreferences } from "../../shared/types/preferences.types";
import type { SessionStorageInfo, SessionStorageOperationState } from "../../shared/types/session.types";
import {
  createSessionStorageDraft,
  sessionStorageDraftNeedsApply,
  synchronizeSessionStorageDraft,
  updateSessionStorageMode,
  updateSessionStoragePath,
} from "../state/sessionStorageDraft";
import type { ChatMode } from "../types/webviewState.types";

interface SettingsActions {
  onClose(): void;
  onPreferencesChange(patch: Partial<ChatPreferences>): void;
  onBrowseStorage(): void;
  onApplyStorage(isDefault: boolean, path: string): void;
  onOpenStorage(): void;
}

export function mountSettingsPanel(
  root: HTMLDetailsElement,
  initialStorage: SessionStorageInfo,
  actions: SettingsActions,
) {
  function required<T extends HTMLElement>(id: string): T {
    const element = root.querySelector<T>(`#${id}`);
    if (!element) {
      throw new Error(`Missing settings panel element: ${id}`);
    }
    return element;
  }

  const settingsClose = required<HTMLButtonElement>("settings-close");
  const settingsInferenceTab = required<HTMLButtonElement>(
    "settings-tab-inference",
  );
  const settingsStorageTab = required<HTMLButtonElement>(
    "settings-tab-storage",
  );
  const settingsInferencePanel =
    required<HTMLElement>("settings-inference");
  const settingsStoragePanel = required<HTMLElement>("settings-storage");
  const contextLength = required<HTMLInputElement>("context-length");
  const temperatureInput = required<HTMLInputElement>("temperature");
  const maxOutput = required<HTMLInputElement>("max-output");
  const maxIterations = required<HTMLInputElement>("max-iterations");
  const autoCompactContext = required<HTMLInputElement>(
    "auto-compact-context",
  );
  const compactionThreshold = required<HTMLInputElement>(
    "context-compaction-threshold",
  );
  const reservedOutputTokens = required<HTMLInputElement>(
    "reserved-output-tokens",
  );
  const summaryTokenBudget = required<HTMLInputElement>(
    "summary-token-budget",
  );
  const iterationsSetting =
    required<HTMLLabelElement>("iterations-setting");
  const reasoningEffort =
    required<HTMLSelectElement>("reasoning-effort");
  const systemPrompt = required<HTMLTextAreaElement>("system-prompt");
  const historyEnabled = required<HTMLInputElement>("history-enabled");
  const storageModeDefault = required<HTMLInputElement>(
    "storage-mode-default",
  );
  const storageModeCustom = required<HTMLInputElement>(
    "storage-mode-custom",
  );
  const storageCustomFields = required<HTMLDivElement>(
    "storage-custom-fields",
  );
  const storageCurrent = required<HTMLElement>("storage-current");
  const storageAvailability = required<HTMLParagraphElement>(
    "storage-availability",
  );
  const storageStatus = required<HTMLParagraphElement>("storage-status");
  const storagePath = required<HTMLInputElement>("storage-path");
  const storageBrowse = required<HTMLButtonElement>("storage-browse");
  const storageChange = required<HTMLButtonElement>("storage-change");
  const storageOpen = required<HTMLButtonElement>("storage-open");
  const storageReset = required<HTMLButtonElement>("storage-reset");
  const storageOperationStatus = required<HTMLDivElement>(
    "storage-operation-status",
  );
  let activeStorage = initialStorage;
  let sessionStorageDraft = createSessionStorageDraft(initialStorage);
  let storageOperationPending = false;
  let generating = false;

  function readNumber(
    input: HTMLInputElement,
    minimum: number,
    maximum: number,
    integer = false,
  ): number | undefined {
    if (!input.value.trim()) {
      return undefined;
    }
    const value = Number(input.value);
    if (
      !Number.isFinite(value) ||
      value < minimum ||
      value > maximum ||
      (integer && !Number.isInteger(value))
    ) {
      return undefined;
    }
    return value;
  }

  function selectSettingsTab(tab: "inference" | "storage"): void {
    const inferenceSelected = tab === "inference";
    settingsInferenceTab.setAttribute(
      "aria-selected",
      String(inferenceSelected),
    );
    settingsInferenceTab.tabIndex = inferenceSelected ? 0 : -1;
    settingsInferencePanel.hidden = !inferenceSelected;
    settingsStorageTab.setAttribute(
      "aria-selected",
      String(!inferenceSelected),
    );
    settingsStorageTab.tabIndex = inferenceSelected ? -1 : 0;
    settingsStoragePanel.hidden = inferenceSelected;
  }

  function renderSessionStorageDraft(): void {
    storageModeDefault.checked = sessionStorageDraft.mode === "default";
    storageModeCustom.checked = sessionStorageDraft.mode === "custom";
    if (storagePath.value !== sessionStorageDraft.customPath) {
      storagePath.value = sessionStorageDraft.customPath;
    }
    storageCustomFields.hidden = sessionStorageDraft.mode !== "custom";
    updateStorageControls();
  }

  function renderSessionStorage(info: SessionStorageInfo): void {
    activeStorage = info;
    sessionStorageDraft = synchronizeSessionStorageDraft(
      sessionStorageDraft,
      info,
    );
    storageCurrent.textContent = info.path;
    storageCurrent.title = info.path;
    storageAvailability.textContent = info.available
      ? "Available"
      : "Unavailable";
    storageAvailability.classList.toggle(
      "storage-availability--error",
      !info.available,
    );
    storageStatus.textContent = info.available
      ? info.isDefault
        ? "Using VS Code global storage."
        : "Using a custom local directory."
      : info.error
        ? `Storage unavailable: ${info.error}`
        : "Storage is unavailable. Retry after the directory or partition is available.";
    storageStatus.classList.toggle(
      "session-storage__status--error",
      !info.available,
    );
    renderSessionStorageDraft();
  }

  function renderStorageOperation(
    operation: SessionStorageOperationState,
    message?: string,
    info?: SessionStorageInfo,
  ): void {
    storageOperationPending =
      operation === "started" || operation === "progress";
    storageOperationStatus.hidden = !message && operation !== "started";
    storageOperationStatus.textContent =
      message ?? (operation === "started" ? "Applying storage changes…" : "");
    storageOperationStatus.className = "storage-operation-status";
    if (operation === "failed") {
      storageOperationStatus.classList.add("storage-operation-status--error");
    } else if (operation === "succeeded") {
      storageOperationStatus.classList.add("storage-operation-status--success");
    }
    if (operation === "succeeded" && info) {
      sessionStorageDraft = createSessionStorageDraft(info);
      renderSessionStorage(info);
    } else {
      renderSessionStorageDraft();
    }
  }

  function updateStorageControls(): void {
    const storageBusy = generating || storageOperationPending;
    const draftMode = sessionStorageDraft.mode;
    storageChange.disabled =
      storageBusy ||
      !sessionStorageDraftNeedsApply(
        sessionStorageDraft,
        activeStorage,
      );
    storageChange.textContent =
      !activeStorage.available &&
      draftMode ===
        (activeStorage.isDefault ? "default" : "custom") &&
      (draftMode === "default" ||
        sessionStorageDraft.customPath.trim() ===
          activeStorage.path)
        ? "Retry Storage"
        : "Apply Storage Changes";
    storageReset.disabled = storageBusy || draftMode === "default";
    storageOpen.disabled =
      storageBusy || !activeStorage.available;
    storageBrowse.disabled = storageBusy || draftMode !== "custom";
    storagePath.disabled = storageBusy || draftMode !== "custom";
    storageModeDefault.disabled = storageBusy;
    storageModeCustom.disabled = storageBusy;
    storageOperationStatus.setAttribute(
      "aria-busy",
      String(storageOperationPending),
    );
  }

  function setPreferences(preferences: ChatPreferences): void {
    contextLength.value = String(preferences.numCtx);
    temperatureInput.value =
      preferences.temperature === undefined
        ? ""
        : String(preferences.temperature);
    maxOutput.value =
      preferences.numPredict === undefined
        ? ""
        : String(preferences.numPredict);
    maxIterations.value = String(preferences.maxIterations);
    autoCompactContext.checked = preferences.autoCompactContext !== false;
    compactionThreshold.value = String(
      preferences.contextCompactionThreshold ??
        DEFAULT_CHAT_PREFERENCES.contextCompactionThreshold,
    );
    reservedOutputTokens.value = String(
      preferences.reservedOutputTokens ??
        DEFAULT_CHAT_PREFERENCES.reservedOutputTokens,
    );
    summaryTokenBudget.value = String(
      preferences.summaryTokenBudget ??
        DEFAULT_CHAT_PREFERENCES.summaryTokenBudget,
    );
    reasoningEffort.value = preferences.reasoningEffort ?? "";
    systemPrompt.value = preferences.systemPrompt;
    historyEnabled.checked = preferences.historyEnabled;
    for (const input of [contextLength, maxIterations, compactionThreshold, reservedOutputTokens, summaryTokenBudget]) {
      input.defaultValue = input.value;
    }
  }

  const listeners = new AbortController();
  const options = { signal: listeners.signal };

  settingsInferenceTab.addEventListener("click", () => selectSettingsTab("inference"), options);
  settingsStorageTab.addEventListener("click", () => selectSettingsTab("storage"), options);
  for (const [tab, name] of [
    [settingsInferenceTab, "inference"],
    [settingsStorageTab, "storage"],
  ] as const) {
    tab.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
        return;
      }
      event.preventDefault();
      const next = name === "inference" ? "storage" : "inference";
      selectSettingsTab(next);
      (next === "inference" ? settingsInferenceTab : settingsStorageTab).focus();
    }, options);
  }
  settingsClose.addEventListener("click", actions.onClose, options);

  function bindInteger(
    input: HTMLInputElement,
    key: "numCtx" | "maxIterations" | "contextCompactionThreshold" | "reservedOutputTokens" | "summaryTokenBudget",
    minimum: number,
    maximum: number,
    resetToDefault = false,
  ): void {
    input.addEventListener("change", () => {
      const value = readNumber(input, minimum, maximum, true);
      if (value !== undefined || resetToDefault) {
        const next = value ?? DEFAULT_CHAT_PREFERENCES[key];
        input.defaultValue = String(next);
        if (resetToDefault) {
          input.value = String(next);
        }
        actions.onPreferencesChange({ [key]: next });
      } else {
        input.value = input.defaultValue;
      }
    }, options);
  }

  bindInteger(contextLength, "numCtx", 256, 131072);
  bindInteger(maxIterations, "maxIterations", 1, 16, true);
  bindInteger(compactionThreshold, "contextCompactionThreshold", 70, 95);
  bindInteger(reservedOutputTokens, "reservedOutputTokens", 64, 32768);
  bindInteger(summaryTokenBudget, "summaryTokenBudget", 64, 2048);

  temperatureInput.addEventListener("change", () => {
    actions.onPreferencesChange({ temperature: readNumber(temperatureInput, 0, 2) });
  }, options);
  maxOutput.addEventListener("change", () => {
    actions.onPreferencesChange({ numPredict: readNumber(maxOutput, 1, 131072, true) });
  }, options);
  reasoningEffort.addEventListener("change", () => {
    const value = reasoningEffort.value;
    actions.onPreferencesChange({
      reasoningEffort: value === "low" || value === "medium" || value === "high" ? value : undefined,
    });
  }, options);
  systemPrompt.addEventListener("input", () => {
    actions.onPreferencesChange({ systemPrompt: systemPrompt.value });
  }, options);
  historyEnabled.addEventListener("change", () => {
    actions.onPreferencesChange({ historyEnabled: historyEnabled.checked });
  }, options);
  autoCompactContext.addEventListener("change", () => {
    actions.onPreferencesChange({ autoCompactContext: autoCompactContext.checked });
  }, options);

  function selectStorageMode(mode: "default" | "custom"): void {
    sessionStorageDraft = updateSessionStorageMode(sessionStorageDraft, mode);
    renderSessionStorageDraft();
  }
  function setSelectedStoragePath(path: string): void {
    sessionStorageDraft = updateSessionStoragePath(sessionStorageDraft, path);
    renderSessionStorageDraft();
  }

  storageModeDefault.addEventListener("change", () => selectStorageMode("default"), options);
  storageModeCustom.addEventListener("change", () => selectStorageMode("custom"), options);
  storagePath.addEventListener("input", () => setSelectedStoragePath(storagePath.value), options);
  storageBrowse.addEventListener("click", actions.onBrowseStorage, options);
  storageChange.addEventListener("click", () => {
    if (!storageChange.disabled) {
      actions.onApplyStorage(sessionStorageDraft.mode === "default", sessionStorageDraft.customPath);
    }
  }, options);
  storageOpen.addEventListener("click", actions.onOpenStorage, options);
  storageReset.addEventListener("click", () => selectStorageMode("default"), options);

  return {
    get open(): boolean {
      return root.open;
    },
    setOpen(open: boolean): void {
      root.open = open;
    },
    setPreferences,
    setStorage: renderSessionStorage,
    setSelectedStoragePath,
    setStorageOperation: renderStorageOperation,
    setControls(preferencesDisabled: boolean, activeRequest: boolean, mode: ChatMode): void {
      for (const input of [
        contextLength, temperatureInput, maxOutput, maxIterations, autoCompactContext,
        compactionThreshold, reservedOutputTokens, summaryTokenBudget, reasoningEffort,
        systemPrompt, historyEnabled,
      ]) {
        input.disabled = preferencesDisabled;
      }
      iterationsSetting.hidden = mode !== "agent";
      generating = activeRequest;
      updateStorageControls();
    },
    dispose(): void {
      listeners.abort();
    },
  };
}
