type KeyInput = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "isComposing" | "defaultPrevented">;

export function calendarKeyAction(event: KeyInput, blocked: boolean, target: Pick<HTMLElement, "isContentEditable" | "closest"> | null) {
  if (blocked || event.defaultPrevented || event.isComposing || target?.isContentEditable
    || target?.closest("input, select, textarea, [role='dialog'], [role='menu']")) return null;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "j") return "jump";
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  if (event.key === " " && target?.closest("button, summary, a")) return null;
  switch (event.key) {
    case "ArrowLeft": return "previousMonth";
    case "ArrowRight": return "nextMonth";
    case "ArrowUp": return "previousYear";
    case "ArrowDown": return "nextYear";
    case " ": return "today";
    default: return null;
  }
}

export function menuFocusIndex(key: string, current: number, count: number): number | null {
  if (!count) return null;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowDown") return (current + 1 + count) % count;
  if (key === "ArrowUp") return current <= 0 ? count - 1 : current - 1;
  return null;
}
