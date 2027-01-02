import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { safeModulePath, validateSourceSet, type SourceSetCheck } from "./source-set.ts";
import {validateTypeScriptSourceSet} from "./typescript-source-set.ts";
import {nodeImage} from "./node-image.ts";

export { safeModulePath } from "./source-set.ts";
export type { SourceSetCheck } from "./source-set.ts";

export interface SandboxResult {
  status: "passed" | "failed" | "timed_out" | "unavailable";
  detail: string;
}

const digest = /^docker\.io\/library\/node@sha256:[0-9a-f]{64}$/;
const unavailable = (detail: string): SandboxResult => ({ status: "unavailable", detail });
// These guards apply only to this loaded module instance. Other instances or
// restarted processes still require a host-wide recovery fence.
let disposalUnconfirmed = false;
let sandboxActive = false;

export interface ModuleCheck { testPath: string; modulePath: string; moduleSource: string }

// This bootstrap receives two prevalidated paths as argv and their bytes on
// stdin. It only writes into the new container's private tmpfs.
const stageFiles = `
import {readFileSync, mkdirSync, writeFileSync} from "node:fs";
import {dirname} from "node:path";
const files = JSON.parse(readFileSync(0, "utf8"));
for (const [index, path] of process.argv.slice(1).entries()) {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, files[index], {flag: "wx"});
}`;

// Source-set paths and bytes are copied and validated before any engine await.
const stageSourceSet = `
import {readFileSync, mkdirSync, writeFileSync} from "node:fs";
import {dirname} from "node:path";
const files = JSON.parse(readFileSync(0, "utf8"));
mkdirSync("/tmp/source", {recursive: true});
for (const {path, source} of files) {
  const target = "/tmp/source/" + path;
  mkdirSync(dirname(target), {recursive: true});
  writeFileSync(target, source, {flag: "wx"});
}`;

// This preflight runs before the source is loaded. It also catches rootless
// engines that warn about unsupported limits and silently ignore a request.
const preflight = `
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
try {
  const read = path => readFileSync(path, "utf8").trim();
  const limit = name => read("/sys/fs/cgroup/" + name);
  const [quota, period] = limit("cpu.max").split(" ").map(Number);
  const status = read("/proc/self/status");
  if (process.versions.node.split(".")[0] !== "24" || process.getuid() !== 65534 ||
      !/^NoNewPrivs:\\s+1$/m.test(status) || !/^CapEff:\\s+0+$/m.test(status) ||
      !/^Seccomp:\\s+2$/m.test(status) || !(Number(limit("memory.max")) <= 268435456) ||
      !(Number(limit("pids.max")) <= 48) || !(quota > 0 && quota <= period) ||
      !Object.keys(networkInterfaces()).every(name => name === "lo")) process.exit(78);
} catch { process.exit(78); }
`;

interface CommandResult { code: number | null; timedOut: boolean; output: string }

// Query output is small and bounded. Source-controlled test output is discarded
// at the OS boundary, so it cannot grow a transcript or enter reports.
function podman(args: string[], timeout: number, source?: string, signal?: AbortSignal): Promise<CommandResult> {
  signal?.throwIfAborted();
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  for (const name of ["HOME", "USER", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return new Promise(resolve => {
    const child = spawn("podman", ["--remote=false", ...args], {
      env, cwd: "/", stdio: [source === undefined ? "ignore" : "pipe", source === undefined ? "pipe" : "ignore", "ignore"],
    });
    let size = 0;
    let output = "";
    let timedOut = false;
    const abort = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", abort, {once: true});
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeout);
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 4096) output += chunk.toString("utf8");
      else child.kill("SIGKILL");
    });
    // Early node/engine exit can close stdin before the source is delivered.
    child.stdin?.on("error", () => {});
    child.stdin?.end(source);
    const finish = (code: number | null) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve({ code, timedOut, output: output.trim() });
    };
    child.once("error", () => finish(null));
    child.once("close", finish);
  });
}

function validateCheck(source: string, image: string, timeoutMs: number): SandboxResult | undefined {
  if (!digest.test(image) || image.length !== "docker.io/library/node@sha256:".length + 64) {
    return unavailable("Select a preloaded official Node image by its exact sha256 digest.");
  }
  if (!source.trim() || Buffer.byteLength(source) > 128 * 1024) {
    return unavailable("The test must contain at most 128 KiB of nonempty source.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 30000) {
    return unavailable("The check deadline must be between 500 and 30000 milliseconds.");
  }
  if (process.platform !== "linux" || process.getuid?.() === 0) {
    return unavailable("Run this check as a non-root user on Linux with rootless Podman.");
  }
}

export function checkProfile(name: string, image: string, timeoutMs: number, moduleCheck?: ModuleCheck) {
  const runtimeChecks = "--import=data:text/javascript," + encodeURIComponent(preflight);
  const launch = moduleCheck
    ? ['umask 077; /usr/local/bin/node --input-type=module -e "$1" "$2" "$3" || exit 78; exec /usr/local/bin/node "$4" --test "$2"',
      "perry-test", stageFiles, "/tmp/source/" + moduleCheck.testPath, "/tmp/source/" + moduleCheck.modulePath, runtimeChecks]
    : ['umask 077; cat > /tmp/check.test.mjs; exec /usr/local/bin/node "$1" --test /tmp/check.test.mjs', "perry-test", runtimeChecks];
  return containerProfile(name, image, timeoutMs, launch);
}

function sourceSetProfile(name: string, image: string, timeoutMs: number, testPath: string) {
  const runtimeChecks = "--import=data:text/javascript," + encodeURIComponent(preflight);
  return containerProfile(name, image, timeoutMs, [
    'umask 077; /usr/local/bin/node --input-type=module -e "$1" || exit 78; cd /tmp/source || exit 78; exec /usr/local/bin/node "$3" --test "$2"',
    "perry-test", stageSourceSet, "/tmp/source/" + testPath, runtimeChecks,
  ]);
}

function containerProfile(name: string, image: string, timeoutMs: number, launch: string[]) {
  return [
    "create", "--name", name, "--rm", "--interactive", "--pull=never",
    "--network=none", "--pid=private", "--ipc=private", "--cgroupns=private",
    "--user=65534:65534", "--read-only", "--read-only-tmpfs=false", "--image-volume=ignore",
    "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777", "--workdir=/tmp",
    "--cap-drop=all", "--security-opt=no-new-privileges", "--no-healthcheck",
    "--memory=256m", "--memory-swap=256m", "--cpus=1", "--pids-limit=48", "--shm-size=8m",
    "--http-proxy=false", "--unsetenv-all", "--log-driver=none",
    "--timeout=" + (Math.ceil(timeoutMs / 1000) + 2), "--stop-timeout=0",
    "--entrypoint=/bin/sh", image, "-ec",
    ...launch,
  ];
}

/** Run the selected committed test, optionally with one committed module. */
export async function runSandboxCheck(source: string, image: string, timeoutMs = 10000, moduleCheck?: ModuleCheck, signal?: AbortSignal): Promise<SandboxResult> {
  signal?.throwIfAborted();
  if (moduleCheck && (!safeModulePath(moduleCheck.testPath) || !safeModulePath(moduleCheck.modulePath)
    || !moduleCheck.testPath.endsWith(".test.mjs") || moduleCheck.testPath === moduleCheck.modulePath
    || moduleCheck.testPath.startsWith(moduleCheck.modulePath + "/") || moduleCheck.modulePath.startsWith(moduleCheck.testPath + "/")
    || Buffer.byteLength(moduleCheck.moduleSource) > 128 * 1024)) {
    return unavailable("Select two distinct regular ES module paths of at most 128 KiB each.");
  }
  const invalid = validateCheck(source, image, timeoutMs);
  if (invalid) return invalid;
  const input = moduleCheck ? JSON.stringify([source, moduleCheck.moduleSource]) : source;
  return runContainer(name => checkProfile(name, image, timeoutMs, moduleCheck), input, timeoutMs, signal);
}

/** Run one selected test with its bounded committed ES module source set. */
export async function runSourceSetCheck(check: SourceSetCheck, image: string, timeoutMs = 10000, signal?: AbortSignal): Promise<SandboxResult> {
  signal?.throwIfAborted();
  const validated = validateSourceSet(check);
  if (!validated.ok) return unavailable(validated.detail);
  const selected = validated.value;
  const source = selected.files.find(file => file.path === selected.testPath)!.source;
  const invalid = validateCheck(source, image, timeoutMs);
  if (invalid) return invalid;
  const input = JSON.stringify(selected.files);
  return runContainer(name => sourceSetProfile(name, image, timeoutMs, selected.testPath), input, timeoutMs, signal);
}

/** Experimental isolated primitive. Admission is repeated here; it is not wired to review jobs. */
export async function runTypeScriptSourceSetCheck(check: unknown, timeoutMs = 10000, signal?: AbortSignal): Promise<SandboxResult> {
  signal?.throwIfAborted();
  const validated = await validateTypeScriptSourceSet(check, signal ? {signal} : {});
  signal?.throwIfAborted();
  if (!validated.ok) return unavailable(validated.detail);
  const selected = validated.value;
  const source = selected.files.find(file => file.path === selected.testPath)!.source;
  const invalid = validateCheck(source, nodeImage, timeoutMs);
  if (invalid) return invalid;
  return runContainer(name => sourceSetProfile(name, nodeImage, timeoutMs, selected.testPath), JSON.stringify(selected.files), timeoutMs, signal);
}

async function runContainer(profile: (name: string) => string[], input: string, timeoutMs: number, signal?: AbortSignal): Promise<SandboxResult> {
  signal?.throwIfAborted();
  if (disposalUnconfirmed) return unavailable("A previous check container could not be confirmed disposed by this sandbox module.");
  if (sandboxActive) return unavailable("Another sandbox check is already running in this sandbox module.");
  sandboxActive = true;
  try {return await runExclusiveContainer(profile, input, timeoutMs, signal);}
  finally {sandboxActive = false;}
}

async function runExclusiveContainer(profile: (name: string) => string[], input: string, timeoutMs: number, signal?: AbortSignal): Promise<SandboxResult> {
  const info = await podman(["info", "--format", "{{.Host.Security.Rootless}} {{.Host.CgroupsVersion}}"], 10000, undefined, signal);
  signal?.throwIfAborted();
  if (info.code !== 0 || info.output !== "true v2") {
    return unavailable("Rootless local Podman with cgroup v2 is required.");
  }
  const name = "perry-check-" + randomUUID();
  const create = profile(name);
  let result = unavailable("Podman could not create the check with the pinned image and required limits.");
  try {
    const created = await podman(create, 15000, undefined, signal);
    signal?.throwIfAborted();
    if (created.code === 0) {
      const run = await podman(["start", "--attach", "--interactive", name], timeoutMs, input, signal);
      signal?.throwIfAborted();
      if (run.timedOut) result = { status: "timed_out", detail: "The check exceeded its wall-clock deadline." };
      else if (run.code === 0) result = { status: "passed", detail: "The isolated Node test process exited successfully." };
      else if (run.code === 1) result = { status: "failed", detail: "The isolated Node test process exited with a failure." };
      else result = unavailable("The engine or its runtime checks could not complete the test.");
    }
  } finally {
    let confirmed = false;
    try {
      const cleanup = await podman(["rm", "--force", "--ignore", "--time=0", name], 10000);
      confirmed = cleanup.code === 0 && !cleanup.timedOut;
    } finally {
      if (!confirmed) {
        disposalUnconfirmed = true;
        result = unavailable("Podman could not confirm disposal of the check container.");
        console.error("Perry could not confirm sandbox container disposal. Stop sandbox work and reconcile the local Podman state.");
      }
    }
  }
  return result;
}
