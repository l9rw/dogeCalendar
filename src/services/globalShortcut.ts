export const DEFAULT_GLOBAL_SHORTCUT = "CmdOrCtrl+Shift+D";

type RecorderKey = Pick<KeyboardEvent, "code" | "key" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey" | "repeat" | "isComposing" | "getModifierState">;
export type RecordedShortcut = { shortcut: string } | { error: "invalid" } | null;

export function recordGlobalShortcut(event: RecorderKey, rightAltHeld = false): RecordedShortcut {
  if (event.repeat || event.isComposing || event.key === "Process" || event.key === "Dead") return null;
  if (/^(Control|Shift|Alt|Meta)(Left|Right)$/.test(event.code)) return null;
  const functionKey = /^F([1-9]|1\d|2[0-4])$/.test(event.code);
  const mainKey = /^(Key[A-Z]|Digit[0-9])$/.test(event.code);
  const count = Number(event.ctrlKey) + Number(event.shiftKey) + Number(event.altKey) + Number(event.metaKey);
  const altgr = event.getModifierState("AltGraph") || (rightAltHeld && event.ctrlKey && event.altKey);
  if ((!functionKey && !mainKey) || !count || altgr
    || (!functionKey && (!(event.ctrlKey || event.metaKey) || count < 2))
    || (event.code === "F4" && event.altKey)
    || (event.code === "KeyQ" && event.metaKey)) return { error: "invalid" };
  const keys = [event.ctrlKey && "Control", event.altKey && "Alt", event.shiftKey && "Shift", event.metaKey && "Super", event.code];
  return { shortcut: keys.filter(Boolean).join("+") };
}

export function displayGlobalShortcut(value: string, isMac: boolean): string {
  return value.split("+").map((key) => {
    if (/^cmdorctrl$/i.test(key)) return isMac ? "Cmd" : "Ctrl";
    if (/^(control|ctrl)$/i.test(key)) return "Ctrl";
    if (/^(super|command|cmd)$/i.test(key)) return isMac ? "Cmd" : "Win";
    if (/^shift$/i.test(key)) return "Shift";
    if (/^alt$/i.test(key)) return isMac ? "Option" : "Alt";
    return key.replace(/^(Key|Digit)/, "");
  }).join(" + ");
}

export function globalShortcutErrorKey(error: unknown): "calendar.globalShortcutInvalid" | "calendar.globalShortcutConflict" | "calendar.globalShortcutSaveError" | "calendar.globalShortcutRollbackError" | "calendar.globalShortcutLastEntry" | "calendar.globalShortcutBusy" | "calendar.globalShortcutCleanupError" | "calendar.globalShortcutError" {
  const code = String(error).split(":")[0];
  switch (code) {
    case "invalid": return "calendar.globalShortcutInvalid";
    case "conflict": return "calendar.globalShortcutConflict";
    case "save": return "calendar.globalShortcutSaveError";
    case "rollback": return "calendar.globalShortcutRollbackError";
    case "lastEntry": return "calendar.globalShortcutLastEntry";
    case "busy": return "calendar.globalShortcutBusy";
    case "cleanup": return "calendar.globalShortcutCleanupError";
    default: return "calendar.globalShortcutError";
  }
}
