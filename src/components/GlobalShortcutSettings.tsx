import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { translator } from "../data/i18n";
import { useSettingsStore } from "../stores/settingsStore";
import { DEFAULT_GLOBAL_SHORTCUT, displayGlobalShortcut, globalShortcutErrorKey, recordGlobalShortcut } from "../services/globalShortcut";
import "./GlobalShortcutSettings.css";

type Config = { enabled: boolean; shortcut: string; error: string | null };

export function GlobalShortcutSettings() {
  const language = useSettingsStore((store) => store.language);
  const { t } = translator(language);
  const isMac = document.documentElement.dataset.platform === "macos";
  const isWindows = document.documentElement.dataset.platform === "windows";
  const [config, setConfig] = useState<Config | null>(null);
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [manualShortcut, setManualShortcut] = useState("");
  const pending = useRef(false);
  const recorder = useRef<HTMLButtonElement>(null);
  const capture = useRef<((shortcut: string) => void) | null>(null);
  const candidate = useRef<{ code: string; shortcut: string } | null>(null);
  const rightAltHeld = useRef(false);

  const stopRecording = () => {
    setRecording(false);
    capture.current = null;
    candidate.current = null;
    rightAltHeld.current = false;
    void invoke("global_shortcut_recording", { enabled: false }).catch(() => {});
  };

  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let cancelled = false;
    const reload = () => {
      if (pending.current) return;
      void invoke<Config>("global_shortcut_get").then((value) => {
        if (!cancelled) setConfig(value);
      }).catch((error) => { if (!cancelled) setError(String(error)); });
    };
    reload();
    const unlisten = getCurrentWindow().listen<string>("global-shortcut-recorded", (event) => capture.current?.(event.payload));
    window.addEventListener("focus", reload);
    window.addEventListener("blur", stopRecording);
    return () => {
      cancelled = true;
      void unlisten.then((stop) => stop()).catch(() => {});
      void invoke("global_shortcut_recording", { enabled: false }).catch(() => {});
      window.removeEventListener("focus", reload);
      window.removeEventListener("blur", stopRecording);
    };
  }, []);

  const save = async (enabled: boolean, shortcut?: string) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    stopRecording();
    setError("");
    try {
      setConfig(await invoke<Config>("global_shortcut_set", { enabled, shortcut }));
    } catch (error) {
      setError(String(error));
      // A failed candidate never replaces the working configuration.
      setConfig(await invoke<Config>("global_shortcut_get").catch(() => config));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  if (!config) return error ? <p className="date-format-error" role="alert">{t(globalShortcutErrorKey(error))}</p> : null;
  const problem = error || config.error;
  return (
    <section className="global-shortcut-settings" aria-label={t("calendar.globalShortcut")}>
      <div className="settings-toggle-row">
        <span className="toggle-label">{t("calendar.globalShortcut")}</span>
        <button type="button" className="settings-toggle" role="switch" aria-checked={config.enabled}
          aria-label={t("calendar.globalShortcut")} disabled={busy || recording} onClick={() => void save(!config.enabled)} />
      </div>
      <p className="settings-description">{t("calendar.globalShortcutHint")}</p>
      <div className="global-shortcut-actions">
        <button type="button" ref={recorder} className="global-shortcut-recorder" disabled={busy}
          aria-label={t("calendar.globalShortcutRecord")} aria-pressed={recording}
          aria-describedby="global-shortcut-record-hint"
          onClick={() => {
            if (recording) { stopRecording(); return; }
            setError("");
            recorder.current?.focus();
            void invoke("global_shortcut_recording", { enabled: true }).then(() => {
              if (document.activeElement !== recorder.current) { stopRecording(); return; }
              capture.current = (shortcut) => void save(config.enabled, shortcut);
              setRecording(true);
            }).catch((error) => setError(String(error)));
          }}
          onBlur={stopRecording}
          onCompositionStart={() => { candidate.current = null; }}
          onKeyDownCapture={(event) => {
            if (!recording) return;
            event.stopPropagation();
            if (event.key === "Escape") { event.preventDefault(); stopRecording(); return; }
            if (event.key === "Tab") { stopRecording(); return; }
            event.preventDefault();
            // WebView2 can report AltGr as Ctrl+Alt without AltGraph set.
            if (isWindows && event.code === "AltRight") rightAltHeld.current = true;
            if (event.nativeEvent.isComposing || event.key === "Dead" || event.key === "Process") candidate.current = null;
            const result = recordGlobalShortcut(event.nativeEvent, rightAltHeld.current);
            if (!result) return;
            if ("error" in result) { candidate.current = null; setError(result.error); return; }
            candidate.current = { code: event.code, shortcut: result.shortcut };
          }}
          onKeyUpCapture={(event) => {
            if (!recording) return;
            event.stopPropagation();
            event.preventDefault();
            if (event.code === "AltRight") rightAltHeld.current = false;
            if (event.nativeEvent.isComposing) { candidate.current = null; return; }
            if (candidate.current?.code === event.code) {
              void save(config.enabled, candidate.current.shortcut);
            }
          }}>
          {recording ? t("calendar.globalShortcutRecording") : displayGlobalShortcut(config.shortcut, isMac)}
        </button>
        <button type="button" className="global-shortcut-reset" disabled={busy || recording || config.shortcut === DEFAULT_GLOBAL_SHORTCUT}
          onClick={() => void save(config.enabled, DEFAULT_GLOBAL_SHORTCUT)}>{t("calendar.globalShortcutReset")}</button>
      </div>
      <p id="global-shortcut-record-hint" className="settings-description" aria-live="polite">
        {t(recording ? "calendar.globalShortcutRecordHint" : "calendar.globalShortcutRecord")}
      </p>
      <details className="global-shortcut-manual">
        <summary>{t("calendar.globalShortcutManual")}</summary>
        <form onSubmit={(event) => {
          event.preventDefault();
          void save(config.enabled, manualShortcut.trim());
        }}>
          <label htmlFor="global-shortcut-manual-input">{t("calendar.globalShortcutManualLabel")}</label>
          <p id="global-shortcut-manual-hint" className="settings-description">{t("calendar.globalShortcutManualHint")}</p>
          <div className="global-shortcut-actions">
            <input id="global-shortcut-manual-input" type="text" value={manualShortcut}
              aria-describedby="global-shortcut-manual-hint" placeholder="Ctrl+Alt+K" autoComplete="off" spellCheck={false}
              maxLength={100} disabled={busy || recording}
              onKeyDown={(event) => {
                if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault();
              }}
              onChange={(event) => setManualShortcut(event.target.value)} />
            <button type="submit" disabled={busy || recording || !manualShortcut.trim()}>{t("calendar.globalShortcutApply")}</button>
          </div>
        </form>
      </details>
      {busy && <p className="settings-description" role="status">{t("calendar.globalShortcutChecking")}</p>}
      {problem && <p className="date-format-error" role="alert">{t(globalShortcutErrorKey(problem))}</p>}
    </section>
  );
}
