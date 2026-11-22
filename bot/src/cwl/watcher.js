// Background CWL watcher: refreshes listed clans & CWL groups from Clash API every 2 minutes,
// keeps the latest answers in memory for !cwlclans, and saves monthly locks when full (SPECS S8, DEC-06).

const {
  DEFAULT_MASTER1_TH,
  getCwlMonth,
  getPruneCutoffMonth,
  calculateSpots,
} = require("./rules");

const DEFAULT_POLL_INTERVAL_MS = 2 * 60 * 1000;

async function readMaster1ThSetting(store) {
  if (!store || typeof store.getSetting !== "function" || !store.isConfigured()) {
    return DEFAULT_MASTER1_TH;
  }
  try {
    const raw = await store.getSetting("master1_th");
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 8 && parsed <= 30
      ? parsed
      : DEFAULT_MASTER1_TH;
  } catch {
    return DEFAULT_MASTER1_TH;
  }
}

function createWatcher(deps = {}) {
  const store = deps.store;
  const clash = deps.clash;
  const logger = deps.logger || require("../logger");
  const nowFn = deps.now || Date.now;
  const leagueSpots = deps.leagueSpots || {};
  const getMaster1Th = deps.getMaster1Th || (() => readMaster1ThSetting(store));
  const intervalMs =
    typeof deps.intervalMs === "number" && deps.intervalMs > 0
      ? deps.intervalMs
      : DEFAULT_POLL_INTERVAL_MS;
  const setPeriodic = deps.setInterval || setInterval;
  const clearPeriodic = deps.clearInterval || clearInterval;

  const cache = new Map(); // tag -> { clan, cwlGroup, fetchedAt }
  let timer = null;
  let refreshing = false;
  let lastPrunedCutoff = "";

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

      const nowMs = nowFn();
      const cwlMonth = getCwlMonth(nowMs);

      if (typeof store.pruneClanStatesBefore === "function") {
        const cutoffMonth = getPruneCutoffMonth(nowMs);
        if (cutoffMonth !== lastPrunedCutoff) {
          try {
            await store.pruneClanStatesBefore(cutoffMonth);
            lastPrunedCutoff = cutoffMonth;
          } catch {
            // Skip refresh silently when DB is unreachable (SPECS S8).
            return;
          }
        }
      }

      const stateByTag = new Map();
      if (typeof store.getClanStatesForMonth === "function") {
        try {
          const states = await store.getClanStatesForMonth(cwlMonth);
          for (const stateRow of states) {
            stateByTag.set(stateRow.tag, stateRow);
          }
        } catch {
          // Skip refresh silently when DB is unreachable (SPECS S8).
          return;
        }
      }

      const master1Th = await getMaster1Th();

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

        if (clanOk && clanData && typeof store.lockClan === "function") {
          const spotsInfo = calculateSpots(clanData, leagueSpots, master1Th);
          const existingState = stateByTag.get(listed.tag);
          const alreadyLocked = Boolean(existingState && existingState.lockedAt > 0);
          if (spotsInfo.isFull && !alreadyLocked) {
            const lockTs = nowFn();
            try {
              await store.lockClan(listed.tag, cwlMonth, lockTs);
              stateByTag.set(listed.tag, {
                ...(existingState || { tag: listed.tag, cwlMonth }),
                lockedAt: lockTs,
              });
              logger.info(`Locked CWL clan for ${cwlMonth} (${spotsInfo.filled}/${spotsInfo.spots}).`);
            } catch (err) {
              logger.warn(
                "Failed to persist CWL clan lock:",
                err && err.message ? err.message : String(err)
              );
            }
          }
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
  readMaster1ThSetting,
  createWatcher,
};
