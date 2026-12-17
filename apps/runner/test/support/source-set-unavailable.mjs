import childProcess from "node:child_process";
import {EventEmitter} from "node:events";
import {syncBuiltinESMExports} from "node:module";

// Leave Git and Node syntax checks real while preventing fixture execution.
const spawn = childProcess.spawn;
childProcess.spawn = function (command, ...args) {
  if (command !== "podman") return spawn.call(this, command, ...args);
  const child = new EventEmitter();
  child.kill = () => false;
  queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn podman ENOENT"), {code: "ENOENT"})));
  return child;
};
syncBuiltinESMExports();
