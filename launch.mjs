import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const runFile = promisify(execFile);
const source = import.meta.dirname;
const home = homedir();
const dataDirectory = join(
  process.platform === "win32" ? process.env.LOCALAPPDATA || join(home, "AppData", "Local")
    : process.platform === "darwin" ? join(home, "Library", "Application Support")
    : process.env.XDG_STATE_HOME || join(home, ".local", "state"),
  "tracker-reader",
);
const runtimeFiles = [
  "package.json", "package-lock.json", "server.mjs", "opencli-adapters.mjs",
  "issue.js", "images.js", "lib/issue-key.mjs", "lib/reader.mjs",
];
const ready = ".ready";

async function findNpmCli() {
  const search = [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter).filter(Boolean)];
  for (const dir of new Set(search)) {
    // macOS and Linux typically symlink bin/npm to npm-cli.js. Windows uses a shim.
    const npm = await realpath(join(dir, "npm")).catch(() => undefined);
    if (npm?.endsWith("npm-cli.js")) return npm;
    const bundled = await realpath(join(dir, "node_modules", "npm", "bin", "npm-cli.js")).catch(() => undefined);
    if (bundled) return bundled;
  }
  throw new Error("Install Node.js 24+ with npm, then restart Codex.");
}

async function prepareRuntime() {
  const contents = await Promise.all(runtimeFiles.map((name) => readFile(join(source, name))));
  const hash = createHash("sha256");
  runtimeFiles.forEach((name, index) => {
    hash.update(name + "\0" + contents[index].length + "\0").update(contents[index]);
  });
  const runtimes = join(dataDirectory, "runtime");
  const runtime = join(runtimes, hash.digest("hex"));
  const isReady = () => realpath(join(runtime, ready)).then(() => true, () => false);
  if (await isReady()) return runtime;

  const npm = await findNpmCli();
  await mkdir(runtimes, { recursive: true });
  const stage = await mkdtemp(join(runtimes, "install-"));
  try {
    await mkdir(join(stage, "lib"));
    await Promise.all(runtimeFiles.map((name, index) => writeFile(join(stage, name), contents[index])));
    try {
      await runFile(process.execPath, [
        npm, "ci", "--ignore-scripts", "--include=dev", "--no-audit", "--no-fund", "--prefer-offline",
        "--fetch-retries=2", "--fetch-retry-mintimeout=1000", "--fetch-retry-maxtimeout=4000", "--fetch-timeout=20000",
      ], { cwd: stage, windowsHide: true, timeout: 125_000 });
    } catch {
      if (await isReady()) return runtime;
      throw new Error("Could not install OpenCLI from npm. Check registry access and restart Codex.");
    }
    await writeFile(join(stage, ready), "");
    try {
      await rename(stage, runtime);
    } catch (error) {
      if (!await isReady()) throw error;
    }
    return runtime;
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

try {
  if (Number(process.versions.node.split(".")[0]) < 24) {
    throw new Error("Tracker Reader requires Node.js 24 or newer.");
  }
  const runtime = await prepareRuntime();
  process.env.TRACKER_READER_DB ||= join(dataDirectory, "checkpoints.sqlite");
  process.env.TRACKER_READER_OPENCLI_HOME = join(dataDirectory, "opencli-home");
  const { serve } = await import(pathToFileURL(join(runtime, "server.mjs")).href);
  await serve();
} catch (error) {
  process.stderr.write(`Tracker Reader: ${error.message}\n`);
  process.exitCode = 1;
}
