// A row that parsed once and is then broken by one bad write still reaches the same session
// (measured): the disk filled, Claude Code rewrote a busy session's row in that minute,
// and from then on nothing could reach it or post from it until the owner reopened it by hand.
// The remembered row is used only when the broken file still names that one session id and the
// process is still the one the row recorded — every other refusal is as before.
import { afterEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { forgetSessionRows, resolveTarget, sessionLiveness } from "../../src/adapters/claude-native-v1/registry.mjs";
import { processStart } from "../../src/adapters/claude-native-v1/darwin-procargs.mjs";
import { createSenderResolver, senderFields } from "../../src/core/sender-auth.mjs";

const roots = []; const closers = [];
afterEach(async () => {
  forgetSessionRows();
  for (const close of closers.splice(0)) await close();
  for (const r of roots.splice(0)) await fsp.rm(r, { recursive: true, force: true });
});
const A = "aaaaaaaa-0000-4000-8000-000000000001", B = "bbbbbbbb-0000-4000-8000-000000000002";

async function bench() {
  const root = await fsp.realpath(await fsp.mkdtemp(path.join("/private/tmp", "upm-lastgood-"))); roots.push(root); await fsp.chmod(root, 0o700);
  const sessionsDir = path.join(root, "sessions"); await fsp.mkdir(sessionsDir, { mode: 0o700 }); await fsp.chmod(sessionsDir, 0o700);
  return { root, sessionsDir };
}
const rowOf = (s, pid, procStart, sessionId) => ({ pid, sessionId, cwd: s.root, procStart, version: "2.1.311", peerProtocol: 1, peerFeatures: ["notify_idle", "reply_across_default_dirs"], messagingSocketPath: path.join(s.root, `${pid}.sock`), name: "fixture-session", status: "idle" });
async function writeRow(s, pid, text, mode = 0o644) { const f = path.join(s.sessionsDir, `${pid}.json`); await fsp.writeFile(f, text); await fsp.chmod(f, mode); return f; }
// A half-written row: the sessionId is there, the rest is cut off.
const cut = (row) => JSON.stringify(row).slice(0, -25);
async function publish(s, pid, procStart, sessionId) {
  const row = rowOf(s, pid, procStart, sessionId);
  const server = net.createServer(() => {}); await new Promise((r, j) => { server.once("error", j); server.listen(row.messagingSocketPath, r); });
  closers.push(() => new Promise((r) => server.close(r))); await fsp.chmod(row.messagingSocketPath, 0o600);
  await writeRow(s, pid, JSON.stringify(row));
  const keyFile = path.join(s.sessionsDir, `${pid}.${crypto.createHash("sha256").update(path.resolve(row.messagingSocketPath)).digest("hex")}.key`);
  await fsp.writeFile(keyFile, JSON.stringify({ procStart, peerToken: "f".repeat(32) })); await fsp.chmod(keyFile, 0o600);
  return row;
}
const me = () => ({ pid: process.pid, procStart: processStart(process.pid) });

test("a row seen whole, then cut short by a bad write: still running", async () => {
  const s = await bench(); const { pid, procStart } = me(); const row = rowOf(s, pid, procStart, A);
  await writeRow(s, pid, JSON.stringify(row));
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("running");
  await writeRow(s, pid, cut(row));
  expect(await sessionLiveness(A, { sessionsDir: s.sessionsDir })).toBe("running");
});

test("never seen whole: a cut row is refused as before", async () => {
  const s = await bench(); const { pid, procStart } = me();
  await writeRow(s, pid, cut(rowOf(s, pid, procStart, A)));
  expect(await sessionLiveness(A, { sessionsDir: s.sessionsDir })).toBe("not_running");
});

test("the broken row names another session id (moved on, then broke): not the remembered one", async () => {
  const s = await bench(); const { pid, procStart } = me();
  await writeRow(s, pid, JSON.stringify(rowOf(s, pid, procStart, A)));
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("running");
  await writeRow(s, pid, cut(rowOf(s, pid, procStart, B)));
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("not_running");
  // and a mix of both ids (a new row written over a longer old one) is not trusted either
  await writeRow(s, pid, `${cut(rowOf(s, pid, procStart, B))}${JSON.stringify(rowOf(s, pid, procStart, A))}`);
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("not_running");
});

test("an empty or id-less broken row is not enough to stand in", async () => {
  const s = await bench(); const { pid, procStart } = me();
  await writeRow(s, pid, JSON.stringify(rowOf(s, pid, procStart, A)));
  await sessionLiveness(A, { sessionsDir: s.sessionsDir });
  await writeRow(s, pid, "");
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("not_running");
  await writeRow(s, pid, "{\"pid\":");
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("not_running");
});

test("the file checks still come first: a broken row others can write is refused", async () => {
  const s = await bench(); const { pid, procStart } = me(); const row = rowOf(s, pid, procStart, A);
  await writeRow(s, pid, JSON.stringify(row));
  await sessionLiveness(A, { sessionsDir: s.sessionsDir });
  await writeRow(s, pid, cut(row), 0o666);
  expect(await sessionLiveness(A, { sessionsDir: s.sessionsDir })).toBe("not_running");
});

test("the process the remembered row names was replaced: refused", async () => {
  const s = await bench(); const { pid } = me(); const old = rowOf(s, pid, "Thu Jan  1 00:00:00 1970", A);
  await writeRow(s, pid, JSON.stringify(old));
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("not_running");
  await writeRow(s, pid, cut(old));
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("not_running");
});

test("a target: resolved from the remembered row, with the key file still checked", async () => {
  const s = await bench(); const { pid, procStart } = me();
  const row = await publish(s, pid, procStart, A);
  const expected = { sessionId: A, cwd: s.root, permissionMode: "bypass", expectedDisplayName: null };
  const opts = { sessionsDir: s.sessionsDir, argvReader: () => ["claude", "--permission-mode", "bypassPermissions"] };
  const first = await resolveTarget(expected, opts);
  expect(first).toMatchObject({ sessionId: A, pid }); expect(first.rowRecovered).toBeUndefined();
  await writeRow(s, pid, cut(row));
  expect(await resolveTarget(expected, opts)).toMatchObject({ sessionId: A, pid, socketPath: row.messagingSocketPath, token: "f".repeat(32), rowRecovered: true });
  // the key file gone: refused even though the row is remembered
  for (const f of await fsp.readdir(s.sessionsDir)) if (f.endsWith(".key")) await fsp.rm(path.join(s.sessionsDir, f));
  await expect(resolveTarget(expected, opts)).rejects.toThrow();
});

// Sender side (the daemon's control socket and receive socket).
const STARTS = { 700: "Tue Sep 29 09:00:00 2026", 900: "Tue Sep 29 10:00:00 2026" };
const PARENT = { 900: 700, 700: 1 };
async function senderStand() {
  const root = await fsp.realpath(await fsp.mkdtemp(path.join("/private/tmp", "upm-lastgood-s-"))); roots.push(root);
  const dir = path.join(root, "sessions"); await fsp.mkdir(dir, { mode: 0o700 });
  const starts = { ...STARTS };
  const resolve = createSenderResolver({ sessionsDir: dir, allowlist: () => ({ "main-claude": { sessionId: A } }), startReader: (pid) => starts[pid], parentReader: (pid) => PARENT[pid] ?? 1, selfPid: 999 });
  const write = async (text) => { const f = path.join(dir, "700.json"); await fsp.writeFile(f, text); await fsp.chmod(f, 0o644); };
  return { resolve, write, starts };
}
const senderRow = (sessionId, procStart = STARTS[700]) => ({ pid: 700, sessionId, procStart, cwd: "/w", name: "s" });

test("sender: a session whose row broke after it was seen whole still posts as itself", async () => {
  const st = await senderStand();
  await st.write(JSON.stringify(senderRow(A)));
  const before = await st.resolve({ pid: 900, procStart: STARTS[900] }, { walk: true });
  expect(before).toMatchObject({ authenticated: true, alias: "main-claude", pid: 700 }); expect(before.rowRecovered).toBeUndefined();
  await st.write(JSON.stringify(senderRow(A)).slice(0, -10));
  const after = await st.resolve({ pid: 900, procStart: STARTS[900] }, { walk: true });
  expect(after).toMatchObject({ authenticated: true, alias: "main-claude", pid: 700, rowRecovered: true });
  expect(senderFields({ pid: 900 }, after)).toMatchObject({ senderAlias: "main-claude", senderRowRecovered: true });
});

test("sender: the process was replaced (same pid, new start time): refused as before", async () => {
  const st = await senderStand();
  await st.write(JSON.stringify(senderRow(A)));
  await st.resolve({ pid: 900, procStart: STARTS[900] }, { walk: true });
  await st.write(JSON.stringify(senderRow(A)).slice(0, -10));
  st.starts[700] = "Wed Sep 30 09:00:00 2026";
  expect(await st.resolve({ pid: 900, procStart: STARTS[900] }, { walk: true })).toMatchObject({ authenticated: false, reason: "process_identity_changed", pid: 700 });
});

test("sender: a broken row naming a different session id is refused as before", async () => {
  const st = await senderStand();
  await st.write(JSON.stringify(senderRow(A)));
  await st.resolve({ pid: 900, procStart: STARTS[900] }, { walk: true });
  await st.write(JSON.stringify(senderRow(B)).slice(0, -10));
  expect(await st.resolve({ pid: 900, procStart: STARTS[900] }, { walk: true })).toEqual({ authenticated: false, reason: "no_session_row" });
});

// Review: three ways the memory could have outlived what the file says.
test("a new id torn mid-write in front of the old row is not the old session", async () => {
  const s = await bench(); const { pid, procStart } = me(); const old = rowOf(s, pid, procStart, A);
  await writeRow(s, pid, JSON.stringify(old));
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("running");
  await writeRow(s, pid, `{"pid":${pid},"sessionId":"${B.slice(0, 20)}${JSON.stringify(old)}`);
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("not_running");
  // junk in front of the old row is not it either
  await writeRow(s, pid, `{"pi${JSON.stringify(old)}`);
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("not_running");
});

test("a row refused as malformed ends the memory; a later break does not revive it", async () => {
  const s = await bench(); const { pid, procStart } = me(); const row = rowOf(s, pid, procStart, A);
  await writeRow(s, pid, JSON.stringify(row));
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("running");
  const { procStart: _drop, ...noStart } = row;
  await writeRow(s, pid, JSON.stringify(noStart));
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("not_running");
  await writeRow(s, pid, cut(row));
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("not_running");
});

test("a whole row for another session ends the memory even when nobody asked about it", async () => {
  const s = await bench(); const { pid, procStart } = me(); const row = rowOf(s, pid, procStart, A);
  await writeRow(s, pid, JSON.stringify(row));
  await sessionLiveness(A, { sessionsDir: s.sessionsDir });
  await writeRow(s, pid, JSON.stringify(rowOf(s, pid, procStart, B)));
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("not_running");
  await writeRow(s, pid, cut(row));
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("not_running");
});

test("rows of ended processes are never remembered, so they cannot push a live one out", async () => {
  const s = await bench(); const { pid, procStart } = me(); const row = rowOf(s, pid, procStart, A);
  await writeRow(s, pid, JSON.stringify(row));
  await sessionLiveness(A, { sessionsDir: s.sessionsDir });
  for (let i = 0; i < 300; i += 1) await writeRow(s, 100000 + i, JSON.stringify(rowOf(s, 100000 + i, "Thu Jan  1 00:00:00 1970", B)));
  await sessionLiveness(B, { sessionsDir: s.sessionsDir });
  await writeRow(s, pid, cut(row));
  expect((await sessionLiveness(A, { sessionsDir: s.sessionsDir }))).toBe("running");
});

test("sender: a row refused as malformed ends the memory", async () => {
  const st = await senderStand();
  await st.write(JSON.stringify(senderRow(A)));
  await st.resolve({ pid: 900, procStart: STARTS[900] }, { walk: true });
  await st.write(JSON.stringify({ pid: 700, sessionId: A }));
  await st.resolve({ pid: 900, procStart: STARTS[900] }, { walk: true });
  await st.write(JSON.stringify(senderRow(A)).slice(0, -10));
  expect(await st.resolve({ pid: 900, procStart: STARTS[900] }, { walk: true })).toMatchObject({ authenticated: false, reason: "no_session_row" });
});

test("a session kept going on its remembered row outlasts many sessions that came and went", async () => {
  const s = await bench(); const { pid, procStart } = me(); const row = rowOf(s, pid, procStart, A);
  await writeRow(s, pid, JSON.stringify(row));
  await sessionLiveness(A, { sessionsDir: s.sessionsDir });
  await writeRow(s, pid, cut(row));
  // 300 other sessions, each seen alive (remembered) and then gone (row removed), in batches
  const alive = {};
  const opts = { sessionsDir: s.sessionsDir, processUidReader: () => process.getuid(), processStartReader: (p) => (p === pid ? procStart : alive[p] ?? "Thu Jan  1 00:00:00 1970") };
  for (let batch = 0; batch < 6; batch += 1) {
    const files = [];
    for (let i = 0; i < 50; i += 1) { const p = 200000 + batch * 50 + i; alive[p] = procStart; files.push(await writeRow(s, p, JSON.stringify(rowOf(s, p, procStart, B)))); }
    await sessionLiveness(B, opts);
    for (const f of files) await fsp.rm(f);
  }
  expect((await sessionLiveness(A, opts))).toBe("running");
});
