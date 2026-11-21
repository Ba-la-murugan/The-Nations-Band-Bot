// Background CWL watcher: refreshes listed clans from Clash API every 2 minutes
// and keeps the latest answers in memory for !cwlclans (SPECS S8, S9, DEC-06).

const DEFAULT_POLL_INTERVAL_MS = 2 * 60 * 1000;

function createWatcher(deps = {}) {
  const store = deps.store;
  const clash = deps.clash;
  const logger = deps.logger || require("../logger");
  const nowFn = deps.now || Date.now;
  const intervalMs =
    typeof deps.intervalMs === "number" && deps.intervalMs > 0
      ? deps.intervalMs
      : DEFAULT_POLL_INTERVAL_MS;
  const setPeriodic = deps.setInterval || setInterval;
  const clearPeriodic = deps.clearInterval || clearInterval;

  const cache = new Map(); // tag -> { clan, fetchedAt }
  let timer = null;
  let refreshing = false;

  async function refreshOnce() {
    if (refreshing) return;
    if (!store || !store.isConfigured() || !clash || !clash.isConfigured()) {
      return;
    }

    refreshing = true;
    try {
      let listedClans;
      try {
        listedClans = await store.listClans();
      } catch {
        // Skip refresh silently when DB is unreachable (SPECS S8).
        return;
      }

      const activeTags = new Set(listedClans.map((c) => c.tag));
      for (const existingTag of cache.keys()) {
        if (!activeTags.has(existingTag)) {
          cache.delete(existingTag);
        }
      }

      if (listedClans.length === 0) {
        return;
      }

      for (const listed of listedClans) {
        const prev = cache.get(listed.tag) || null;
        let clanData = prev ? prev.clan : null;
        let clanOk = false;
        let fetchedAt = prev ? prev.fetchedAt : 0;

        try {
          const nextClan = await clash.getClan(listed.tag);
          if (nextClan) {
            clanData = nextClan;
            clanOk = true;
          }
        } catch {
          // Failed read keeps the older cached clan answer (SPECS S8).
        }

        let cwlGroup = prev ? prev.cwlGroup || null : null;
        let cwlOk = typeof clash.getCwlGroup !== "function";
        if (!cwlOk) {
          try {
            cwlGroup = await clash.getCwlGroup(listed.tag);
            cwlOk = true;
          } catch {
            // Failed read keeps the older cached CWL group answer (SPECS S8).
          }
        }

        if (clanData) {
          if (clanOk && cwlOk) {
            fetchedAt = nowFn();
          } else if (fetchedAt === 0 && (clanOk || cwlOk)) {
            fetchedAt = nowFn();
          }
          cache.set(listed.tag, {
            clan: clanData,
            cwlGroup,
            fetchedAt,
          });
        }
      }
    } finally {
      refreshing = false;
    }
  }

  function start() {
    if (timer) return;
    Promise.resolve()
      .then(() => refreshOnce())
      .catch((err) => {
        logger.warn("Initial CWL refresh failed:", err && err.message ? err.message : String(err));
      });
    timer = setPeriodic(() => {
      refreshOnce().catch((err) => {
        logger.warn("Periodic CWL refresh failed:", err && err.message ? err.message : String(err));
      });
    }, intervalMs);
    if (timer && typeof timer.unref === "function") {
      timer.unref();
    }
  }

  function stop() {
    if (timer) {
      clearPeriodic(timer);
      timer = null;
    }
  }

  function getCachedClan(tag) {
    return cache.get(tag) || null;
  }

  function getGameDataOldestAt() {
    const configured = Boolean(clash && clash.isConfigured());
    if (!configured || cache.size === 0) {
      return { configured, oldestAt: 0 };
    }
    let oldestAt = 0;
    for (const entry of cache.values()) {
      if (entry.fetchedAt > 0 && (oldestAt === 0 || entry.fetchedAt < oldestAt)) {
        oldestAt = entry.fetchedAt;
      }
    }
    return { configured, oldestAt };
  }

  return {
    refreshOnce,
    start,
    stop,
    getCachedClan,
    getGameDataOldestAt,
  };
}

module.exports = {
  DEFAULT_POLL_INTERVAL_MS,
  createWatcher,
};
