// Finding git and gh on Windows and elsewhere. The lookups run against a made-up machine, so every platform is tested
// on every platform; the last test runs the real thing on whatever this is (CI runs it on Windows too).
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const built = await build({ stdin: { contents: `export * from "./server/deps.ts";`, resolveDir: process.cwd(), loader: "ts" }, bundle: true, write: false, platform: "node", format: "cjs", packages: "external" });
const module_ = { exports: {} };
new Function("require", "module", "exports", built.outputFiles[0].text)(require, module_, module_.exports);
const deps = module_.exports;

/** A machine with these files on it. Windows file names ignore case. */
function machine(platform, files, env = {}) {
  const key = (path) => (platform === "win32" ? path.toLowerCase() : path);
  const have = new Set(files.map(key));
  const home = platform === "win32" ? "C:\\Users\\alice" : "/home/alice";
  return { platform, env, home, runs: async (path) => have.has(key(path)) };
}
const GIT = "C:\\Program Files\\Git\\cmd\\git.exe";
const GH = "C:\\Program Files\\GitHub CLI\\gh.exe";
const PATH = "C:\\Windows\\system32;C:\\Program Files\\Git\\cmd;C:\\Program Files\\GitHub CLI\\";

test("Windows: a program on PATH is found as the .exe it really is", async () => {
  const host = machine("win32", [GIT, GH], { PATH });
  assert.equal(await deps.resolveBinary("git", [""], host), GIT);
  assert.equal(await deps.resolveBinary("gh", [""], host), GH);
  assert.equal(await deps.resolveBinary("tailscale", [""], host), null);
});

test("Windows: only what can run without a shell counts, not a script of the same name", async () => {
  const shims = ["C:\\shims\\gh", "C:\\shims\\gh.cmd", "C:\\shims\\gh.bat"];
  assert.equal(await deps.resolveBinary("gh", [""], machine("win32", shims, { PATH: "C:\\shims" })), null);
  assert.equal(await deps.resolveBinary("gh", [""], machine("win32", [...shims, GH], { PATH: `C:\\shims;${PATH}` })), GH);
});

test("Windows: the usual install folders are searched when PATH misses them", async () => {
  const env = { PATH: "C:\\Windows\\system32", ProgramFiles: "D:\\Apps", LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local", ProgramData: "C:\\ProgramData" };
  for (const [name, file] of [
    ["git", "D:\\Apps\\Git\\cmd\\git.exe"],
    ["gh", "D:\\Apps\\GitHub CLI\\gh.exe"],
    ["git", "C:\\Users\\alice\\AppData\\Local\\Programs\\Git\\cmd\\git.exe"],
    ["gh", "C:\\Users\\alice\\scoop\\shims\\gh.exe"],
    ["gh", "C:\\ProgramData\\chocolatey\\bin\\gh.exe"],
    ["tailscale", "D:\\Apps\\Tailscale\\tailscale.exe"],
  ]) assert.equal(await deps.resolveBinary(name, [""], machine("win32", [file], env)), file);
  assert.equal(await deps.resolveBinary("git", [""], machine("win32", [GIT], {})), GIT, "no ProgramFiles variable");
});

test("Windows: a path set by hand works with or without .exe, and SEND_TO_PASEO_BIN_DIRS is split on ;", async () => {
  const host = machine("win32", ["E:\\tools\\git.exe", GIT], { PATH });
  assert.equal(await deps.resolveBinary("git", ["E:\\tools\\git.exe"], host), "E:\\tools\\git.exe");
  assert.equal(await deps.resolveBinary("git", ["E:\\tools\\git"], host), "E:\\tools\\git.exe");
  const dirs = machine("win32", ["E:\\two\\gh.exe", GH], { PATH: "", SEND_TO_PASEO_BIN_DIRS: "E:\\one;E:\\two" });
  assert.equal(await deps.resolveBinary("gh", [""], dirs), "E:\\two\\gh.exe");
});

test("macOS and Linux: the bare name, PATH first, then the usual folders", async () => {
  assert.equal(await deps.resolveBinary("gh", [""], machine("darwin", ["/opt/homebrew/bin/gh"], { PATH: "/usr/bin:/bin" })), "/opt/homebrew/bin/gh");
  assert.equal(await deps.resolveBinary("git", [""], machine("linux", ["/custom/git", "/usr/bin/git"], { PATH: "relative:/custom" })), "/custom/git");
  assert.equal(await deps.resolveBinary("gh", [""], machine("linux", ["/home/alice/.local/bin/gh"], { PATH: "" })), "/home/alice/.local/bin/gh");
  assert.equal(await deps.resolveBinary("git", [""], machine("linux", ["/usr/bin/git.exe"], { PATH: "/usr/bin" })), null);
});

test("the install advice is for the machine it's shown on", () => {
  assert.match(deps.installHints("win32").git, /winget install --id Git\.Git/);
  assert.match(deps.installHints("win32").gh, /winget install --id GitHub\.cli/);
  assert.match(deps.installHints("darwin").gh, /brew install gh/);
  assert.match(deps.installHints("linux").git, /apt install git/);
  for (const platform of ["win32", "darwin"]) assert.doesNotMatch(JSON.stringify(deps.installHints(platform)), /apt/);
});

// The first start of a program on a fresh Windows machine can take several seconds; the plugin's own 5 s is not what this checks.
const FIRST_RUN = { timeoutMs: 60_000 };
test("here: git is found and runs", async () => {
  const git = await deps.findGit();
  assert.ok(git, "git found");
  assert.match((await deps.runProcess(git, ["--version"], FIRST_RUN)).stdout, /^git version/);
  // GitHub's Windows runner has the GitHub CLI too, in its usual folder.
  if (process.platform === "win32" && process.env.GITHUB_ACTIONS) {
    const gh = await deps.findGh();
    assert.match(gh ?? "", /\.exe$/i);
    assert.match((await deps.runProcess(gh, ["--version"], FIRST_RUN)).stdout, /^gh version/);
  }
});
