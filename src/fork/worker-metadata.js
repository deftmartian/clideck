// A leaf file: persistence loads it, and providers load persistence (antigravity-provider), so it must not load providers.
function workerMetadata(value = {}) {
  // Fork, side shells: the owning agent session rides the same metadata path as worker ownership.
  const side = typeof value.sideOf === 'string' && value.sideOf ? { sideOf: value.sideOf } : {};
  if (typeof value.spawnedBySessionId !== 'string' || !value.spawnedBySessionId) return side;
  return {
    ...side,
    spawnedBySessionId: value.spawnedBySessionId,
    ...(value.workerWorktree && { workerWorktree: String(value.workerWorktree) }),
  };
}

module.exports = { workerMetadata };
