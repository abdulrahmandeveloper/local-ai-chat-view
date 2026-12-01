import * as assert from "node:assert/strict";
import { DEFAULT_CHAT_PREFERENCES } from "../chat/shared/constants/preferences.constants";
import type { ChatPreferences } from "../chat/shared/types/preferences.types";
import { mountSettingsPanel } from "../chat/webview/components/SettingsPanel";

class SettingsElement extends EventTarget {
  value = "";
  defaultValue = "";
  textContent = "";
  disabled = false;
  checked = false;
  readonly classList = { add() {}, toggle() {} };

  setAttribute(): void {}
}

suite("Settings panel", () => {
  test("keeps Browse as a draft until Apply and follows committed storage", () => {
    const elements = new Map<string, SettingsElement>();
    function element(id: string): SettingsElement {
      let result = elements.get(id);
      if (!result) {
        result = new SettingsElement();
        elements.set(id, result);
      }
      return result;
    }
    const root = { open: false, querySelector: (selector: string) => element(selector.slice(1)) };
    const active = { path: "/default", isDefault: true, available: true };
    const requests: unknown[] = [];
    const patches: Array<Partial<ChatPreferences>> = [];
    const panel = mountSettingsPanel(root as unknown as HTMLDetailsElement, active, {
      onClose: () => {},
      onOpenStorage: () => {},
      onPreferencesChange: (patch) => patches.push(patch),
      onBrowseStorage: () => requests.push("browse"),
      onApplyStorage: (isDefault, path) => requests.push({ isDefault, path }),
    });

    panel.setPreferences(DEFAULT_CHAT_PREFERENCES);
    panel.setStorage(active);
    panel.setControls(false, false, "chat");
    assert.equal(element("storage-change").disabled, true);

    element("storage-mode-custom").dispatchEvent(new Event("change"));
    element("storage-browse").dispatchEvent(new Event("click"));
    panel.setSelectedStoragePath("/chosen");
    panel.setStorage(active);
    assert.equal(element("storage-path").value, "/chosen");
    assert.equal(element("storage-current").textContent, "/default");
    assert.deepEqual(requests, ["browse"]);

    element("storage-change").dispatchEvent(new Event("click"));
    panel.setStorageOperation("succeeded", "Applied", {
      path: "/chosen", isDefault: false, available: true,
    });
    assert.equal(element("storage-current").textContent, "/chosen");
    assert.equal(element("storage-change").disabled, true);
    assert.deepEqual(requests, ["browse", { isDefault: false, path: "/chosen" }]);

    element("auto-compact-context").checked = false;
    element("auto-compact-context").dispatchEvent(new Event("change"));
    element("context-compaction-threshold").value = "90";
    element("context-compaction-threshold").dispatchEvent(new Event("change"));
    panel.dispose();
    element("history-enabled").dispatchEvent(new Event("change"));
    assert.deepEqual(patches, [{ autoCompactContext: false }, { contextCompactionThreshold: 90 }]);
  });
});
