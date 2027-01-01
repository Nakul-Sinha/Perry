import {execFile} from "node:child_process";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {SandboxJournal} from "./sandbox-journal.ts";

const name = /^perry-check-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const unavailable = {version:1, status:"unavailable"} as const;

// Only fixed local-engine queries are allowed. Never return engine output.
function podman(args:string[]):Promise<string> {
  const env:NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "USER", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return new Promise((resolve, reject) => {
    execFile("podman", ["--remote=false", ...args], {cwd:"/", env, encoding:"utf8", timeout:10_000,
      maxBuffer:16 * 1024, windowsHide:true}, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

/** A read-only observation, never authorization to execute or clear anything. */
export async function inspectSandbox(journalPath:string):Promise<
  typeof unavailable | {version:1; status:"observed"; journalEntries:number; unrecognizedNames:number; containers:number}> {
  if (process.platform !== "linux" || !process.getuid || process.getuid() === 0) return unavailable;
  let journal:SandboxJournal | undefined;
  try {
    journal = await SandboxJournal.open(journalPath);
    const before = await journal.unresolved();
    if (before.overflow) return unavailable;
    if ((await podman(["info", "--format", "{{.Host.Security.Rootless}} {{.Host.CgroupsVersion}}"])).trim() !== "true v2") return unavailable;
    const raw = await podman(["ps", "--all", "--filter", "name=perry-check-", "--format", "{{.Names}}"]);
    // Each line must be one exact Perry-generated name. Ambiguous output cannot
    // prove the inventory is complete and is never emitted to the operator.
    const lines = raw === "" ? [] : raw.replace(/\n$/, "").split("\n");
    if (lines.length > 100 || lines.some(line => !name.test(line)) || new Set(lines).size !== lines.length) return unavailable;
    const after = await journal.unresolved();
    if (after.overflow || JSON.stringify([...before.names].sort()) !== JSON.stringify([...after.names].sort())) return unavailable;
    return {version:1, status:"observed", journalEntries:after.names.length,
      unrecognizedNames:after.names.filter(entry => entry === "unknown").length, containers:lines.length};
  } catch {return unavailable;}
  finally {await journal?.close().catch(() => {});}
}

async function main():Promise<void> {
  const result = process.argv.length === 3 ? await inspectSandbox(process.argv[2]!) : unavailable;
  console.log(JSON.stringify(result));
  if (result.status === "unavailable") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) void main();
