import type { SessionStorageInfo } from "../../shared/types/session.types";

export type SessionStorageMode = "default" | "custom";

export interface SessionStorageDraft {
  mode: SessionStorageMode;
  customPath: string;
  dirty: boolean;
}

export function createSessionStorageDraft(
  active: SessionStorageInfo,
): SessionStorageDraft {
  return {
    mode: active.isDefault ? "default" : "custom",
    customPath: active.isDefault ? "" : active.path,
    dirty: false,
  };
}

export function synchronizeSessionStorageDraft(
  draft: SessionStorageDraft,
  active: SessionStorageInfo,
): SessionStorageDraft {
  return draft.dirty ? draft : createSessionStorageDraft(active);
}

export function updateSessionStorageMode(
  draft: SessionStorageDraft,
  mode: SessionStorageMode,
): SessionStorageDraft {
  return { ...draft, mode, dirty: true };
}

export function updateSessionStoragePath(
  draft: SessionStorageDraft,
  customPath: string,
): SessionStorageDraft {
  return { ...draft, mode: "custom", customPath, dirty: true };
}

export function sessionStorageDraftNeedsApply(
  draft: SessionStorageDraft,
  active: SessionStorageInfo,
): boolean {
  if (!active.available || draft.mode !== (active.isDefault ? "default" : "custom")) {
    return true;
  }
  return draft.mode === "custom" && draft.customPath.trim() !== active.path;
}
