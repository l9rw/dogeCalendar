import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import ts from "typescript";

test("countdown IPC uses the native contract and keeps credentials out of config snapshots", async () => {
  const source = await readFile(new URL("./countdownApi.ts", import.meta.url), "utf8");
  const mockUrl = `data:text/javascript;base64,${Buffer.from(`
    export const calls = [];
    export const invoke = async (command, args) => {
      calls.push({ command, args });
      if (command === "countdown_clear_expired") return 2;
      if (command === "countdown_calendar") return { occurrences: [{ id: "r", title: "Repeat", target_at: 2030000000 }], next: null };
    };
  `).toString("base64")}`;
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText.replace('"@tauri-apps/api/core"', JSON.stringify(mockUrl));
  const { countdownApi } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
  const { calls } = await import(mockUrl);

  await countdownApi.list();
  await countdownApi.save(null, "Reminder", 2030000000, "en");
  await countdownApi.save("event-id", "Edited", 2030000001, "zh", 900, "lunar_yearly", "once");
  await countdownApi.delete("event-id");
  await countdownApi.config();
  assert.deepEqual(calls.splice(0), [
    { command: "countdown_list", args: undefined },
    { command: "countdown_save", args: { id: null, title: "Reminder", targetAt: 2030000000, language: "en", leadSeconds: 60, repeat: "none", missedPolicy: "silent" } },
    { command: "countdown_save", args: { id: "event-id", title: "Edited", targetAt: 2030000001, language: "zh", leadSeconds: 900, repeat: "lunar_yearly", missedPolicy: "once" } },
    { command: "countdown_delete", args: { id: "event-id" } },
    { command: "notification_config_get", args: undefined },
  ]);

  assert.equal(await countdownApi.clearExpired(), 2);
  assert.deepEqual(await countdownApi.calendar("2026-12-01", "2026-12-31"), {
    occurrences: [{ id: "r", title: "Repeat", target_at: 2030000000 }], next: null,
  });
  assert.deepEqual(calls.splice(0), [
    { command: "countdown_clear_expired", args: undefined },
    { command: "countdown_calendar", args: { startDate: "2026-12-01", endDate: "2026-12-31" } },
  ]);

  const config = {
    bark_enabled: true, bark_server: "https://api.day.app", bark_configured: true,
    serverchan_enabled: false, serverchan_configured: true,
  };
  await countdownApi.saveConfig(config, null, "");
  await countdownApi.saveConfig(config, "new-device-key", "sctp123tNEW");
  assert.deepEqual(calls.splice(0), [
    { command: "notification_config_save", args: {
      config: { bark_enabled: true, bark_server: "https://api.day.app", serverchan_enabled: false },
      barkKey: null, serverchanKey: "",
    } },
    { command: "notification_config_save", args: {
      config: { bark_enabled: true, bark_server: "https://api.day.app", serverchan_enabled: false },
      barkKey: "new-device-key", serverchanKey: "sctp123tNEW",
    } },
  ]);
  for (const channel of ["system", "bark", "serverchan"]) await countdownApi.test(channel, "en");
  assert.deepEqual(calls.map((call) => call.args.channel), ["system", "bark", "serverchan"]);
  assert.ok(calls.every((call) => call.command === "notification_test" && call.args.language === "en"));
});

test("countdown exported types cover recurrence, calendar and scheduling status", async () => {
  const source = await readFile(new URL("./countdownApi.ts", import.meta.url), "utf8");
  const file = ts.createSourceFile("countdownApi.ts", source, ts.ScriptTarget.Latest, true);
  const aliases = new Map(file.statements.filter(ts.isTypeAliasDeclaration).map((node) => [node.name.text, node.type]));
  const literals = (name) => aliases.get(name).types.map((node) => node.literal.text);
  assert.deepEqual(literals("CountdownRepeat"), ["none", "daily", "weekly", "monthly", "yearly", "lunar_yearly"]);
  assert.deepEqual(literals("MissedPolicy"), ["silent", "once"]);
  const properties = (name) => Object.fromEntries(aliases.get(name).members.map((node) => [node.name.text, node.type.getText(file)]));
  assert.deepEqual(properties("CountdownOccurrence"), { id: "string", title: "string", target_at: "number" });
  assert.deepEqual(properties("CountdownCalendar"), { occurrences: "CountdownOccurrence[]", next: "CountdownOccurrence | null" });
  const event = properties("CountdownEvent");
  assert.equal(event.lead_seconds, "number");
  assert.equal(event.repeat, "CountdownRepeat");
  assert.equal(event.missed_policy, "MissedPolicy");
  assert.equal(event.next_at, "number | null");
  assert.equal(event.missed, "boolean");
  const native = await readFile(new URL("../../src-tauri/src/commands/countdown.rs", import.meta.url), "utf8");
  const registrations = await readFile(new URL("../../src-tauri/src/lib.rs", import.meta.url), "utf8");
  for (const command of ["countdown_list", "countdown_save", "countdown_delete", "countdown_clear_expired", "countdown_calendar"]) {
    assert.match(native, new RegExp(`pub fn ${command}\\(`));
    assert.ok(registrations.includes(`commands::countdown::${command},`));
  }
});
