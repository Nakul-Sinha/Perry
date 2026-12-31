import {constants} from "node:fs";
import {open, opendir, unlink, type FileHandle} from "node:fs/promises";
import {randomUUID} from "node:crypto";

const namePattern = /^perry-check-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const invalid = () => new Error("The sandbox incident journal is unavailable.");

/** Linux-only primitive. The caller owns concurrency, recovery and integration. */
export class SandboxJournal {
  private readonly dir:FileHandle;
  private constructor(dir:FileHandle) {this.dir = dir;}

  static async open(path:string):Promise<SandboxJournal> {
    if (process.platform !== "linux" || !process.getuid || process.getuid() === 0 || !path.startsWith("/")) throw invalid();
    let dir:FileHandle | undefined;
    try {
      dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const stat = await dir.stat();
      if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw invalid();
      // procfs anchors all operations to the validated directory descriptor.
      await dir.sync();
      return new SandboxJournal(dir);
    } catch {await dir?.close().catch(() => {}); throw invalid();}
  }

  private location(name:string):string {return `/proc/self/fd/${this.dir.fd}/${name}`;}

  async record():Promise<string> {
    const name = "perry-check-" + randomUUID();
    let file:FileHandle | undefined;
    try {
      file = await open(this.location(name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      await file.writeFile(name + "\n", "utf8");
      await file.sync();
      await file.close(); file = undefined;
      await this.dir.sync();
      return name;
    } catch {await file?.close().catch(() => {}); throw invalid();}
  }

  /** Invoke only after the container engine has confirmed disposal. */
  async confirmDisposed(name:string):Promise<void> {
    if (!namePattern.test(name)) throw invalid();
    let file:FileHandle | undefined;
    try {
      file = await open(this.location(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0 || stat.nlink !== 1 || stat.size !== Buffer.byteLength(name) + 1
        || await file.readFile("utf8") !== name + "\n") throw invalid();
      await file.close(); file = undefined;
      await unlink(this.location(name)); await this.dir.sync();
    } catch {await file?.close().catch(() => {}); throw invalid();}
  }

  /** Any entry, including a malformed one, means unresolved state. */
  async unresolved(limit = 100):Promise<{names:string[]; overflow:boolean}> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw invalid();
    const names:string[] = [];
    try {
      const directory = await opendir(`/proc/self/fd/${this.dir.fd}`);
      for await (const entry of directory) {
        if (names.length === limit) return {names, overflow:true};
        // Do not return attacker-controlled or malformed names to callers.
        names.push(namePattern.test(entry.name) && entry.isFile() ? entry.name : "unknown");
      }
      return {names, overflow:false};
    } catch {throw invalid();}
  }

  async close():Promise<void> {await this.dir.close();}
}
