import {constants} from "node:fs";
import {lstat, mkdir, open, rmdir, type FileHandle} from "node:fs/promises";

const lockName = "sandbox-admission.lock";
const unavailable = () => new Error("The sandbox admission lock is unavailable.");

/** Disconnected Linux candidate. The caller must provide the recovery fence. */
export class SandboxAdmissionLock {
  private readonly parent:FileHandle;
  private readonly lock:FileHandle;
  private closed = false;

  private constructor(parent:FileHandle, lock:FileHandle) {this.parent = parent; this.lock = lock;}

  static async acquire(path:string):Promise<SandboxAdmissionLock> {
    if (process.platform !== "linux" || !process.getuid || process.getuid() === 0 || !path.startsWith("/")) throw unavailable();
    let parent:FileHandle | undefined, lock:FileHandle | undefined;
    try {
      parent = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const parentInfo = await parent.stat();
      if (!parentInfo.isDirectory() || parentInfo.uid !== process.getuid() || (parentInfo.mode & 0o077) !== 0) throw unavailable();
      const target = `/proc/self/fd/${parent.fd}/${lockName}`;
      // A pre-existing file, symlink, directory or stale lock always refuses admission.
      await mkdir(target, {mode:0o700});
      lock = await open(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const info = await lock.stat();
      if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) throw unavailable();
      await lock.sync();
      await parent.sync();
      return new SandboxAdmissionLock(parent, lock);
    } catch {
      // Once mkdir succeeds, retain the entry even if a later operation fails.
      await lock?.close().catch(() => {});
      await parent?.close().catch(() => {});
      throw unavailable();
    }
  }

  /** Only call after every container is confirmed disposed and journal uncertainty is cleared. */
  async releaseAfterDisposal():Promise<void> {
    if (this.closed) throw unavailable();
    try {
      const target = `/proc/self/fd/${this.parent.fd}/${lockName}`;
      const [opened, current] = await Promise.all([this.lock.stat(), lstat(target)]);
      if (!current.isDirectory() || opened.dev !== current.dev || opened.ino !== current.ino) throw unavailable();
      await rmdir(target);
      // A failed sync leaves durability uncertain even if the name is now absent.
      await this.parent.sync();
      this.closed = true;
      await this.lock.close();
      await this.parent.close();
    } catch {throw unavailable();}
  }

  /** Closing descriptors never clears the on-disk lock. */
  async close():Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.lock.close();
    await this.parent.close();
  }
}
