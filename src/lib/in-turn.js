const waiting = new Map();

/**
 * Run work with the same key one after another in this process.
 * Only for speed: transactions that change the same bank counter would otherwise collide and back off.
 * It protects nothing by itself, because other processes do not wait. The database checks stay the guard.
 */
export async function inTurn(key, work) {
  const previous = waiting.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(work);
  waiting.set(key, current);
  try {
    return await current;
  } finally {
    if (waiting.get(key) === current) {
      waiting.delete(key);
    }
  }
}
