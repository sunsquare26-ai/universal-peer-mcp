import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildOpenCommand, printableOpen, shellQuote } from "../../src/core/open.mjs";

const base = { root: "/state", binDir: "/opt/upm/bin", claudeBin: "/abs/claude", codexBin: "/abs/codex", environment: { PATH: "/usr/bin" } };
const claude = (permissionMode) => ({ kind: "claude", sessionId: "10000000-3312-4e8d-8e25-18f525d75bb2", cwd: "/work", permissionMode });

describe("open builds the one command that keeps a session a peer", () => {
  test("claude: absolute argv[0], explicit resume id and the recorded mode", () => {
    const plan = buildOpenCommand({ ...base, alias: "a-claude", peer: claude("bypass") });
    expect(plan.argv).toEqual(["/abs/claude", "--resume", "10000000-3312-4e8d-8e25-18f525d75bb2", "--permission-mode", "bypassPermissions"]);
    expect(plan.cwd).toBe("/work");
    expect(plan.env).toEqual({ UNIVERSAL_PEER_MCP_STATE_DIR: "/state", PATH: "/opt/upm/bin:/usr/bin" });
  });
  test("a prompting alias reopens prompting, and may pick another prompting flag", () => {
    expect(buildOpenCommand({ ...base, alias: "p", peer: claude("prompting") }).argv.at(-1)).toBe("default");
    expect(buildOpenCommand({ ...base, alias: "p", peer: claude("prompting"), permissionFlag: "auto" }).argv.at(-1)).toBe("auto");
  });
  test("open never crosses between prompting and bypass", () => {
    expect(() => buildOpenCommand({ ...base, alias: "p", peer: claude("prompting"), permissionFlag: "bypassPermissions" })).toThrow(expect.objectContaining({ code: "OPEN_PERMISSION_CHANGE" }));
    expect(() => buildOpenCommand({ ...base, alias: "b", peer: claude("bypass"), permissionFlag: "auto" })).toThrow(expect.objectContaining({ code: "OPEN_PERMISSION_CHANGE" }));
  });
  test("codex: shared app-server so the doorbell can ring it, explicit thread", () => {
    const plan = buildOpenCommand({ ...base, alias: "c", peer: { kind: "codex", threadId: "01a10000-8d9b-7ba0-8228-4bef09bbe67e" }, cwd: "/work" });
    expect(plan.argv).toEqual(["/abs/codex", "--remote", "unix://", "--no-alt-screen", "-C", "/work", "resume", "01a10000-8d9b-7ba0-8228-4bef09bbe67e"]);
  });
  test("missing pieces are named, never guessed", () => {
    expect(() => buildOpenCommand({ ...base, claudeBin: null, alias: "a", peer: claude("bypass") })).toThrow(expect.objectContaining({ code: "OPEN_CLAUDE_NOT_FOUND" }));
    expect(() => buildOpenCommand({ ...base, alias: "c", peer: { kind: "codex", threadId: "01a10000-8d9b-7ba0-8228-4bef09bbe67e" }, cwd: null })).toThrow(expect.objectContaining({ code: "OPEN_CWD_UNKNOWN" }));
  });
  test("no bin dir, PATH untouched", () => {
    expect(buildOpenCommand({ ...base, binDir: null, alias: "a", peer: claude("bypass") }).env.PATH).toBe("/usr/bin");
  });
});

// Measured: sessions retyped the --print JSON by hand, two dropped the absolute argv[0] for a bare
// `claude` and came back misopened (argv_executable_mismatch). --print now leads
// with the line to type and carries a shell line built from the same argv.
describe("open --print hands over lines to paste, not JSON to retype", () => {
  test("run is the one open line; the plan itself is still all there", () => {
    const plan = buildOpenCommand({ ...base, alias: "a-claude", peer: claude("bypass") });
    const shown = printableOpen(plan);
    expect(shown.run).toBe("universal-peer-mcp open a-claude");
    expect(shown.argv).toEqual(plan.argv);
    expect(shown.env).toEqual(plan.env);
    expect(shown.shell).toBe(`cd /work && UNIVERSAL_PEER_MCP_STATE_DIR=/state PATH=/opt/upm/bin:/usr/bin /abs/claude --resume 10000000-3312-4e8d-8e25-18f525d75bb2 --permission-mode bypassPermissions`);
  });
  test("codex: the shell line is the resume on the shared app server", () => {
    const plan = buildOpenCommand({ ...base, binDir: null, alias: "c", peer: { kind: "codex", threadId: "01a10000-8d9b-7ba0-8228-4bef09bbe67e" }, cwd: "/work" });
    const shown = printableOpen(plan);
    expect(shown.shell).toBe("cd /work && UNIVERSAL_PEER_MCP_STATE_DIR=/state PATH=/usr/bin /abs/codex --remote unix:// --no-alt-screen -C /work resume 01a10000-8d9b-7ba0-8228-4bef09bbe67e");
  });
  test("run keeps the options open was given, so it plans the same command (review r1)", () => {
    const plan = buildOpenCommand({ ...base, alias: "p", peer: claude("prompting"), permissionFlag: "plan" });
    expect(printableOpen(plan, { options: { "--permission-mode": "plan", "--claude": "/my claude", "--cwd": null } }).run).toBe("universal-peer-mcp open p --claude '/my claude' --permission-mode plan");
    expect(printableOpen(plan).run).toBe("universal-peer-mcp open p");
  });
  test("an empty PATH stays without the current directory (review r1, P1)", () => {
    const plan = buildOpenCommand({ ...base, environment: { PATH: "" }, alias: "a", peer: claude("bypass") });
    expect(plan.env.PATH).toBe("/opt/upm/bin");
    expect(printableOpen(plan).shell).toContain(" PATH=/opt/upm/bin /abs/claude ");
  });
  test("quoting: shellQuote leaves safe words alone and wraps the rest", () => {
    expect(shellQuote("/a/b-c_d.e")).toBe("/a/b-c_d.e");
    expect(shellQuote("")).toBe("''");
    expect(shellQuote("my project")).toBe("'my project'");
    expect(shellQuote("it's $HOME")).toBe(`'it'\\''s $HOME'`);
  });
  test("the shell line, run by sh, executes exactly the planned argv, cwd and env", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "upm open print "));
    try {
      const work = path.join(dir, "it's work"); fs.mkdirSync(work);
      const bin = path.join(dir, "fake $claude"); const out = path.join(dir, "out.json");
      fs.writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} -e 'require("fs").writeFileSync(process.env.OUT, JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd(), state: process.env.UNIVERSAL_PEER_MCP_STATE_DIR, path: process.env.PATH }))' -- "$0" "$@"\n`, { mode: 0o755 });
      const plan = buildOpenCommand({ ...base, root: "/st ate", binDir: "/opt/upm bin", environment: { PATH: "/usr/bin:/bin" }, claudeBin: bin, alias: "a-claude", peer: { ...claude("bypass"), cwd: work } });
      const { shell } = printableOpen(plan);
      const child = Bun.spawn(["/bin/sh", "-c", shell], { env: { PATH: "/somewhere/else", OUT: out }, stdout: "ignore", stderr: "inherit" });
      expect(await child.exited).toBe(0);
      const seen = JSON.parse(fs.readFileSync(out, "utf8"));
      expect(seen.argv.slice(-5)).toEqual(plan.argv);
      expect(fs.realpathSync(seen.cwd)).toBe(fs.realpathSync(work));
      expect(seen.state).toBe("/st ate");
      expect(seen.path).toBe("/opt/upm bin:/usr/bin:/bin");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
