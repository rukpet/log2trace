// Child processes started by start.js (or by a test) have an IPC channel to the
// parent. When the parent goes away, that channel closes and the child follows.
// This is what stops the shop on Windows, where a killed parent cannot signal its children.

export function exitWithParent() {
  if (process.send) process.on('disconnect', () => process.exit(0));
}
