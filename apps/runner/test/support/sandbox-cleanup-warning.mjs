import childProcess from "node:child_process";
import {EventEmitter} from "node:events";
import {PassThrough} from "node:stream";
import {syncBuiltinESMExports} from "node:module";

const spawn = childProcess.spawn;
childProcess.spawn = function (command, args, ...options) {
  if (command !== "podman") return spawn.call(this, command, args, ...options);
  const child = Object.assign(new EventEmitter(), {
    stdout:new PassThrough(), stdin:new PassThrough(),
    kill() {queueMicrotask(() => child.emit("close", null)); return true;},
  });
  queueMicrotask(() => {
    if (args.includes("info")) {child.stdout.write("true v2"); child.emit("close", 0);}
    else if (args.includes("create")) child.emit("close", 0);
    else if (args.includes("start")) process.kill(process.pid, "SIGTERM");
    else if (args.includes("rm")) child.emit("close", 125);
  });
  return child;
};
syncBuiltinESMExports();
