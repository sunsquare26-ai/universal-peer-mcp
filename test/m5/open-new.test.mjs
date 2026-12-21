import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildNewSessionCommand, newSessionPrompt, planNewSession } from "../../src/core/open.mjs";

// Owners kept asking sessions for "the command that opens a new session in bypass mode, connected
// to the peer network"; the hand-written launchers registered with --replace. `open --new` is that
// launcher, without moving anyone's alias.
const SID = "20000000-0000-4000-8000-0000000000bb";
const base = { root: "/state", binDir: "/opt/upm/bin", claudeBin: "/abs/claude", environment: { PATH: "/usr/bin" }, sessionId: SID, cwd: "/work" };
const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
function stateDir({ targets = {}, codexPeers = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "upm-new-")); dirs.push(root);
  fs.chmodSync(root, 0o700);
  fs.writeFileSync(path.join(root, "targets.json"), JSON.stringify(targets), { mode: 0o600 });
  fs.writeFileSync(path.join(root, "codex-peers.json"), JSON.stringify(codexPeers), { mode: 0o600 });
  const work = path.join(root, "work"); fs.mkdirSync(work);
  const claude = path.join(root, "claude"); fs.writeFileSync(claude, "#!/bin/sh\n", { mode: 0o755 });
  return { root, work, claude };
}

describe("open --new: one command for a new session that joins by itself", () => {
  test("absolute claude, a fresh explicit id, the name, an explicit mode, and a first prompt that registers", () => {
    const plan = buildNewSessionCommand({ ...base, alias: "promo-claude", permissionFlag: "bypassPermissions" });
    expect(plan.argv.slice(0, 7)).toEqual(["/abs/claude", "--session-id", SID, "--name", "promo-claude", "--permission-mode", "bypassPermissions"]);
    expect(plan.argv[7]).toBe(newSessionPrompt("promo-claude"));
    expect(plan).toMatchObject({ alias: "promo-claude", kind: "claude", new: true, cwd: "/work", sessionId: SID });
    expect(plan.env).toEqual({ UNIVERSAL_PEER_MCP_STATE_DIR: "/state", PATH: "/opt/upm/bin:/usr/bin" });
  });
  test("the first prompt registers without --replace, so a taken alias is refused, never moved", () => {
    const prompt = newSessionPrompt("promo-claude");
    expect(prompt).toContain("universal-peer-mcp register --alias promo-claude`");
    expect(prompt).not.toContain("register --alias promo-claude --replace");
  });
  test("without --permission-mode it opens prompting; bypass only when asked; unknown modes refused", () => {
    expect(buildNewSessionCommand({ ...base, alias: "a-new" }).argv[6]).toBe("default");
    expect(buildNewSessionCommand({ ...base, alias: "a-new", permissionFlag: "plan" }).argv[6]).toBe("plan");
    expect(() => buildNewSessionCommand({ ...base, alias: "a-new", permissionFlag: "yolo" })).toThrow(expect.objectContaining({ code: "OPEN_PERMISSION_UNKNOWN" }));
    expect(() => buildNewSessionCommand({ ...base, alias: "a-new", permissionFlag: "dangerously-skip-permissions" })).toThrow(expect.objectContaining({ code: "OPEN_PERMISSION_UNKNOWN" }));
  });
  test("bad alias, bad id and a missing claude are named", () => {
    expect(() => buildNewSessionCommand({ ...base, alias: "--cwd" })).toThrow(expect.objectContaining({ code: "OPEN_USAGE" }));
    expect(() => buildNewSessionCommand({ ...base, alias: "Bad_Name" })).toThrow(expect.objectContaining({ code: "OPEN_USAGE" }));
    expect(() => buildNewSessionCommand({ ...base, alias: "a-new", sessionId: "nope" })).toThrow();
    expect(() => buildNewSessionCommand({ ...base, alias: "a-new", claudeBin: null })).toThrow(expect.objectContaining({ code: "OPEN_CLAUDE_NOT_FOUND" }));
  });
});

describe("planNewSession reads the owner's directory first", () => {
  const claudeRow = { sessionId: "10000000-0000-4000-8000-0000000000aa", cwd: "/tmp", permissionMode: "bypass" };
  test("a free alias plans a new session with a fresh id each time", async () => {
    const s = stateDir({ targets: { "old-claude": claudeRow } });
    const one = await planNewSession("new-claude", { root: s.root, claude: s.claude, cwd: s.work, environment: { PATH: "" } });
    const two = await planNewSession("new-claude", { root: s.root, claude: s.claude, cwd: s.work, environment: { PATH: "" } });
    expect(one.argv[0]).toBe(s.claude); expect(one.cwd).toBe(s.work);
    expect(one.sessionId).not.toBe(two.sessionId);
    expect(one.argv[2]).toBe(one.sessionId);
  });
  test("an alias already registered (Claude or Codex) is refused and pointed at open <alias>", async () => {
    const s = stateDir({ targets: { "old-claude": claudeRow }, codexPeers: { "old-codex": { threadId: "01a10000-8d9b-7ba0-8228-4bef09bbe67e" } } });
    for (const alias of ["old-claude", "old-codex"]) {
      const refused = planNewSession(alias, { root: s.root, claude: s.claude, cwd: s.work });
      await expect(refused).rejects.toMatchObject({ code: "OPEN_NEW_ALIAS_TAKEN" });
      await expect(planNewSession(alias, { root: s.root, claude: s.claude, cwd: s.work })).rejects.toThrow(`universal-peer-mcp open ${alias}`);
    }
  });
  test("a folder that is not there, not absolute, or not a folder is refused", async () => {
    const s = stateDir();
    for (const cwd of [path.join(s.root, "gone"), "relative/dir", s.claude]) {
      await expect(planNewSession("a-new", { root: s.root, claude: s.claude, cwd })).rejects.toMatchObject({ code: "OPEN_CWD_MISSING" });
    }
  });
  test("no directory files yet (a fresh install) is an empty directory, not an error", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upm-new-empty-")); dirs.push(root); fs.chmodSync(root, 0o700);
    const claude = path.join(root, "claude"); fs.writeFileSync(claude, "#!/bin/sh\n", { mode: 0o755 });
    const plan = await planNewSession("first-claude", { root, claude, cwd: root, environment: { PATH: "" } });
    expect(plan.alias).toBe("first-claude");
  });
});
