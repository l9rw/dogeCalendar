import type { UpdateCheck, UpdateProgress, UpdateStatus } from "./ipc";

export type UpdateState = {
  currentVersion: string;
  status: UpdateStatus;
  release: UpdateCheck["release"];
  progress: UpdateProgress | null;
  error: string;
  cancelling: boolean;
};

export const initialUpdateState: UpdateState = {
  currentVersion: "", status: "idle", release: null, progress: null, error: "", cancelling: false,
};

export function createUpdateController(options: {
  preferences: () => { network: boolean; includeBeta: boolean; autoCheck: boolean };
  synchronize: () => Promise<void>;
  api: {
    check: (includeBeta: boolean) => Promise<UpdateCheck>;
    install: (version: string, includeBeta: boolean) => Promise<void>;
    cancel: () => Promise<void>;
  };
  ignored: () => string | null;
  saveIgnored: (version: string) => void;
  offlineMessage: () => string;
  publish: (state: UpdateState) => void;
}) {
  let state = { ...initialUpdateState };
  let revision = 0;
  let active = true;
  let nativeInstallStarted = false;
  let nativeInstallReady = false;
  let cancelRequested = false;
  const publish = (patch: Partial<UpdateState>) => {
    state = { ...state, ...patch };
    if (active) options.publish(state);
  };
  const current = (id: number, beta: boolean) => active && revision === id
    && options.preferences().network && options.preferences().includeBeta === beta;
  const cancelNative = async () => {
    try { await options.api.cancel(); }
    catch (error) { if (active && state.status === "installing") publish({ error: String(error), cancelling: false }); }
  };
  return {
    // React StrictMode may set up an effect again after its cleanup.
    activate() { active = true; },
    dispose() { active = false; revision++; },
    version(currentVersion: string) { publish({ currentVersion }); },
    ignore() {
      if (!state.release || state.status === "installing") return false;
      try {
        options.saveIgnored(state.release.version);
        publish({ status: "idle", release: null, error: "" });
        return true;
      } catch (error) {
        publish({ status: "error", error: String(error) });
        return false;
      }
    },
    preferencesChanged() {
      if (state.status === "installing") return;
      revision++;
      publish({ status: "idle", release: null, progress: null, error: "" });
    },
    async check(automatic = false) {
      if (!active || state.status === "installing") return;
      const { network, includeBeta, autoCheck } = options.preferences();
      if (automatic && (!autoCheck || !network)) return;
      const id = ++revision;
      if (!network) {
        publish({ status: "error", release: null, error: options.offlineMessage() });
        return;
      }
      if (!automatic) publish({ status: "checking", release: null, progress: null, error: "" });
      try {
        await options.synchronize();
        if (!current(id, includeBeta)) return;
        const result = await options.api.check(includeBeta);
        if (!current(id, includeBeta) || (automatic && !options.preferences().autoCheck)) return;
        publish({ currentVersion: result.currentVersion });
        if (automatic) {
          let ignored: string | null = null;
          try { ignored = options.ignored(); } catch { /* Storage failure must not discard a valid update. */ }
          if (!result.release || ignored === result.release.version) return;
        }
        publish({ release: result.release, status: result.release ? "available" : result.hasRelease ? "current" : "unreleased", error: "" });
      } catch (error) {
        if (current(id, includeBeta) && !automatic) publish({ status: "error", error: String(error) });
      }
    },
    async install() {
      if (!active || state.status !== "available" || !state.release) return;
      const { network, includeBeta } = options.preferences();
      if (!network) { publish({ status: "error", error: options.offlineMessage() }); return; }
      const id = ++revision;
      const version = state.release.version;
      nativeInstallStarted = false;
      nativeInstallReady = false;
      cancelRequested = false;
      publish({ status: "installing", error: "", cancelling: false, progress: { version, phase: "checking", downloaded: 0, total: null } });
      try {
        await options.synchronize();
        if (!active || revision !== id) return;
        if (cancelRequested || !options.preferences().network) throw new Error("cancelled: update cancelled");
        nativeInstallStarted = true;
        await options.api.install(version, includeBeta);
      } catch (error) {
        if (!active || revision !== id) return;
        const cancelled = (error instanceof Error ? error.message : String(error)).startsWith("cancelled:");
        publish({ status: cancelled ? "available" : "error", error: cancelled ? "" : String(error), progress: null, cancelling: false });
      } finally {
        nativeInstallStarted = false;
      }
    },
    async cancel() {
      if (state.status !== "installing" || state.progress?.phase === "installing" || state.cancelling) return;
      cancelRequested = true;
      publish({ cancelling: true });
      // Native commands can be dispatched out of order. Its first progress
      // event acknowledges the installation slot before we send cancellation.
      if (nativeInstallStarted && nativeInstallReady) await cancelNative();
    },
    progress(progress: UpdateProgress) {
      if (!active || state.status !== "installing" || progress.version !== state.release?.version) return;
      if (state.progress?.phase === "installing") return;
      const first = !nativeInstallReady;
      nativeInstallReady = true;
      publish({ progress });
      if (first && cancelRequested && progress.phase !== "installing") void cancelNative();
    },
  };
}
