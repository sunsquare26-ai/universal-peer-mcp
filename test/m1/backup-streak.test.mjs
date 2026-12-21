import { afterEach, expect, test } from "bun:test";
import fsp from "node:fs/promises";
import path from "node:path";
import { AlertSink } from "../../src/core/alerts.mjs";
import { BACKUP_ALARM_AFTER_FAILURES, runMaintenance } from "../../src/core/maintenance.mjs";
import { openStore, tempRoot } from "./helpers.mjs";

// 2026-12-14..21: the backup volume refused the daemon now and then (EPERM) and the first refusal each
// day alarmed, seven mornings running, while every archive was on the volume by evening.
const roots = [];
afterEach(async () => { for (const r of roots.splice(0)) await fsp.rm(r, { recursive: true, force: true }); });
const HOUR = 3_600_000;

async function stand() {
  const root = await tempRoot(); roots.push(root);
  const store = await openStore(root); await store.append("daemon_started", {});
  const file = path.join(root, "alerts.jsonl");
  const alerts = new AlertSink({ file });
  const read = async () => { const text = await fsp.readFile(file, "utf8").catch(() => ""); return text.trim() ? text.trim().split("\n").map((l) => JSON.parse(l)) : []; };
  return { root, store, alerts, read };
}
const config = { retentionDays: 30, backupDestination: "/Volumes/backup-disk" };
const refused = async () => { throw Object.assign(new Error("operation not permitted"), { code: "EPERM" }); };
const said = (error) => async () => ({ configured: true, remote: false, copied: 0, invalid: [], error });
const copied = async () => ({ configured: true, remote: false, copied: 2, invalid: [], conflicts: [] });
const at = (h) => Date.parse("2026-12-20T00:49:00Z") + h * HOUR;

test("a refusal that clears before the streak is reached raises nothing", async () => {
  const s = await stand(); const backupStreak = { failures: 0 };
  for (let h = 0; h < BACKUP_ALARM_AFTER_FAILURES - 1; h += 1) await runMaintenance({ ...s, now: at(h), config, backup: refused, backupStreak });
  expect(backupStreak.failures).toBe(BACKUP_ALARM_AFTER_FAILURES - 1);
  const report = await runMaintenance({ ...s, now: at(BACKUP_ALARM_AFTER_FAILURES), config, backup: copied, backupStreak });
  expect(backupStreak.failures).toBe(0); expect(report.backupFailuresInARow).toBe(0);
  expect(await s.read()).toEqual([]);
});

test("refused every hour: one alarm once the streak is reached, with the code, and only one that day", async () => {
  const s = await stand(); const backupStreak = { failures: 0 };
  for (let h = 0; h < BACKUP_ALARM_AFTER_FAILURES + 3; h += 1) await runMaintenance({ ...s, now: at(h), config, backup: refused, backupStreak });
  const alerts = await s.read();
  expect(alerts.map((a) => [a.kind, a.code, a.key])).toEqual([["backup_failed", "EPERM", "backup_failed:2026-12-20"]]);
});

test("an error the backup reports (unplugged disk) counts the same way", async () => {
  const s = await stand(); const backupStreak = { failures: 0 };
  for (let h = 0; h < BACKUP_ALARM_AFTER_FAILURES; h += 1) {
    expect(await s.read()).toEqual([]);
    await runMaintenance({ ...s, now: at(h), config, backup: said("DESTINATION_MISSING"), backupStreak });
  }
  expect((await s.read()).map((a) => a.code)).toEqual(["DESTINATION_MISSING"]);
});

test("a success in between starts the count again", async () => {
  const s = await stand(); const backupStreak = { failures: 0 };
  const pattern = [refused, refused, refused, copied, refused, refused, refused, copied];
  for (const [h, backup] of pattern.entries()) await runMaintenance({ ...s, now: at(h), config, backup, backupStreak });
  expect(await s.read()).toEqual([]);
});

test("what the files say is never delayed: an invalid archive or a differing copy alarms at once", async () => {
  const s = await stand(); const backupStreak = { failures: 0 };
  await runMaintenance({ ...s, now: at(0), config, backup: async () => ({ configured: true, remote: false, copied: 0, invalid: [{ day: "2026-12-19", reason: "digest" }], conflicts: [] }), backupStreak });
  expect((await s.read()).map((a) => a.code)).toEqual(["ARCHIVE_INVALID"]);
  const t = await stand();
  await runMaintenance({ ...t, now: at(0), config, backup: async () => ({ configured: true, remote: false, copied: 1, invalid: [], conflicts: ["events-2026-12-19.jsonl.gz"] }), backupStreak: { failures: 0 } });
  expect((await t.read()).map((a) => a.code)).toEqual(["DESTINATION_CONFLICT"]);
});

test("an integrity problem does not reset the count, and is not alarmed twice by the streak", async () => {
  const s = await stand(); const backupStreak = { failures: BACKUP_ALARM_AFTER_FAILURES };
  await runMaintenance({ ...s, now: at(0), config, backup: async () => ({ configured: true, remote: false, copied: 0, invalid: [{ day: "2026-12-19", reason: "digest" }], error: "PERMISSION_DENIED" }), backupStreak });
  expect(backupStreak.failures).toBe(BACKUP_ALARM_AFTER_FAILURES + 1);
  // The one alarm of the day names what the files say, not the disk that also refused.
  expect((await s.read()).map((a) => a.code)).toEqual(["ARCHIVE_INVALID"]);
});

test("a caller that keeps no streak alarms on the first failure, as before", async () => {
  const s = await stand();
  await runMaintenance({ ...s, now: at(0), config, backup: refused });
  expect((await s.read()).map((a) => a.code)).toEqual(["EPERM"]);
});

// Codex review r1: a day whose .jsonl.gz is gone made verifyArchive throw, and the throw went down
// the "disk did not answer" path, waiting four runs. It is an invalid archive, alarmed at once.
// Two closed days with explicit dates (review r2: real timestamps put both rows on one day).
async function twoDays() {
  const s = await stand(); const archive = path.join(s.root, "archive"); const disk = path.join(s.root, "disk");
  await fsp.mkdir(disk, { mode: 0o700 });
  const events = [
    { seq: 1, type: "daemon_started", at: "2026-12-18T05:00:00.000Z" },
    { seq: 2, type: "daemon_started", at: "2026-12-19T05:00:00.000Z" }
  ];
  const store = { events, append: async (type, fields) => { events.push({ seq: events.length + 1, type, at: new Date().toISOString(), ...fields }); } };
  return { ...s, store, archive, disk };
}
const later = Date.parse("2026-12-21T02:00:00Z");

test("an archive that cannot be read back is invalid at once, and the other day is still copied", async () => {
  const s = await twoDays();
  await runMaintenance({ ...s, now: later, config: { retentionDays: 3650, backupDestination: null } });
  expect((await fsp.readdir(s.archive)).filter((f) => f.endsWith(".jsonl.gz")).sort()).toEqual(["events-2026-12-18.jsonl.gz", "events-2026-12-19.jsonl.gz"]);
  await fsp.rm(path.join(s.archive, "events-2026-12-18.jsonl.gz"));
  const backupStreak = { failures: 0 };
  const report = await runMaintenance({ ...s, now: later, config: { retentionDays: 3650, backupDestination: s.disk }, backupStreak });
  expect(report.backup.invalid).toEqual([{ day: "2026-12-18", reason: "unreadable:ENOENT" }]);
  expect((await s.read()).filter((a) => a.kind === "backup_failed").map((a) => a.code)).toEqual(["ARCHIVE_INVALID"]);
  expect(backupStreak.failures).toBe(0);
  expect((await fsp.readdir(s.disk)).sort()).toEqual(["events-2026-12-19.jsonl.gz", "events-2026-12-19.manifest.json"]);
});

test("a copy refused part-way keeps the invalid day it found: alarmed at once as invalid, the refusal counted", async () => {
  const s = await twoDays();
  await runMaintenance({ ...s, now: later, config: { retentionDays: 3650, backupDestination: null } });
  await fsp.rm(path.join(s.archive, "events-2026-12-18.jsonl.gz"));
  await fsp.chmod(s.disk, 0o500);
  const backupStreak = { failures: 0 };
  let report;
  try { report = await runMaintenance({ ...s, now: later, config: { retentionDays: 3650, backupDestination: s.disk }, backupStreak }); }
  finally { await fsp.chmod(s.disk, 0o700); }
  expect(report.backup.invalid).toEqual([{ day: "2026-12-18", reason: "unreadable:ENOENT" }]);
  expect(report.backup.error).toBe("EACCES");
  expect((await s.read()).filter((a) => a.kind === "backup_failed").map((a) => a.code)).toEqual(["ARCHIVE_INVALID"]);
  expect(backupStreak.failures).toBe(1);
});
