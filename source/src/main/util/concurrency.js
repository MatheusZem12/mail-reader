// Runs `fn` over `items` with at most `limit` calls in flight. Both mail APIs
// reject a burst ("too many concurrent requests"), so every fan-out goes
// through here. Results keep the order of `items`.
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Serializes async work: each task starts only after the previous one settled.
function createQueue() {
  let tail = Promise.resolve();
  return function enqueue(task) {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  };
}

module.exports = { mapWithConcurrency, createQueue };
