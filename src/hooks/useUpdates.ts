import { useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { translator } from "../data/i18n";
import { updateApi, type UpdateProgress } from "../services/ipc";
import { createUpdateController, initialUpdateState } from "../services/updateController";
import { syncRuntimePreferences, useSettingsStore } from "../stores/settingsStore";

const IGNORED_UPDATE_KEY = "calendar-ignored-update";

export function useUpdates() {
  const [state, setState] = useState(initialUpdateState);
  const progressReady = useRef<Promise<unknown>>(Promise.resolve());
  const [controller] = useState(() => createUpdateController({
    preferences: () => {
      const settings = useSettingsStore.getState();
      return { ...settings.update, network: settings.modules.network };
    },
    synchronize: async () => { await progressReady.current; await syncRuntimePreferences(); },
    api: updateApi,
    ignored: () => localStorage.getItem(IGNORED_UPDATE_KEY),
    saveIgnored: (version) => localStorage.setItem(IGNORED_UPDATE_KEY, version),
    offlineMessage: () => translator(useSettingsStore.getState().language).t("modules.offline"),
    publish: setState,
  }));

  useEffect(() => {
    controller.activate();
    if (!("__TAURI_INTERNALS__" in window)) return () => controller.dispose();
    let active = true;
    void getVersion().then((version) => { if (active) controller.version(version); }).catch(console.error);
    const progress = listen<UpdateProgress>("update-progress", ({ payload }) => controller.progress(payload));
    progressReady.current = progress;
    void progress.catch(console.error);
    const unsubscribe = useSettingsStore.subscribe((next, previous) => {
      if (next.update.includeBeta !== previous.update.includeBeta || next.modules.network !== previous.modules.network) {
        controller.preferencesChanged();
        if (!next.modules.network) void controller.cancel();
      }
    });
    void controller.check(true);
    return () => {
      active = false;
      controller.dispose();
      unsubscribe();
      void progress.then((stop) => stop()).catch(console.error);
    };
  }, [controller]);
  return { ...state, controller };
}
