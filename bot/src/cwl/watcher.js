// Background CWL watcher: refreshes listed clans & CWL groups from Clash API every 2 minutes,
// keeps the latest answers in memory for !cwlclans, saves monthly locks when full,
// and posts one "clan is full" alert per clan per CWL month (SPECS S8, DEC-06).

const {
  DEFAULT_MASTER1_TH,
  sanitizeClanDisplayName,
  getCwlMonth,
  getPruneCutoffMonth,
  calculateSpots,
  evaluateClanState,
} = require("./rules");

const DEFAULT_POLL_INTERVAL_MS = 2 * 60 * 1000;
const DEFAULT_ALERT_RETRY_WINDOW_MS = 10 * 60 * 1000;
const WATCHER_CLAN_CONCURRENCY = 3;

// Runs async work across items with a fixed worker cap while preserving input order.
async function mapWithConcurrency(items, concurrency, worker) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const workerCount = Math.min(Math.max(1, Math.trunc(concurrency) || 1), items.length);
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

async function readMaster1ThSetting(store, logger = null, fallback = DEFAULT_MASTER1_TH) {
  if (!store || typeof store.getSetting !== "function" || !store.isConfigured()) {
    return DEFAULT_MASTER1_TH;
  }
  try {
    const raw = await store.getSetting("master1_th");
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 8 && parsed <= 30
      ? parsed
      : DEFAULT_MASTER1_TH;
  } catch (err) {
    if (logger && typeof logger.warn === "function") {
      logger.warn(
        "Failed to read master1_th setting; using fallback:",
        err && err.message ? err.message : String(err)
      );
    }
    return fallback;
  }
}

function createWatcher(deps = {}) {
  const store = deps.store;
  const clash = deps.clash;
  const logger = deps.logger || require("../logger");
  const nowFn = deps.now || Date.now;
  const leagueSpots = deps.leagueSpots || {};
  let lastKnownMaster1Th = DEFAULT_MASTER1_TH;
  let lastKnownSpotOverrides = Object.create(null);
  const getMaster1Th =
    deps.getMaster1Th ||
    (async () => {
      const nextValue = await readMaster1ThSetting(store, logger, lastKnownMaster1Th);
      lastKnownMaster1Th = nextValue;
      return nextValue;
    });
  const alertChannelId = typeof deps.alertChannelId === "string" ? deps.alertChannelId.trim() : "";
  const sendAlert = typeof deps.sendAlert === "function" ? deps.sendAlert : null;
  const isAlertChannelConnected =
    typeof deps.isAlertChannelConnected === "function" ? deps.isAlertChannelConnected : () => true;
  const alertRetryWindowMs =
    typeof deps.alertRetryWindowMs === "number" && deps.alertRetryWindowMs > 0
      ? deps.alertRetryWindowMs
      : DEFAULT_ALERT_RETRY_WINDOW_MS;
  const intervalMs =
    typeof deps.intervalMs === "number" && deps.intervalMs > 0
      ? deps.intervalMs
      : DEFAULT_POLL_INTERVAL_MS;
  const setPeriodic = deps.setInterval || setInterval;
  const clearPeriodic = deps.clearInterval || clearInterval;

  const cache = new Map(); // tag -> { clan, cwlGroup, fetchedAt }
  const sentAlertKeys = new Set();
  const missedAlertKeys = new Set();
  let timer = null;
  let refreshing = false;
  let lastPrunedCutoff = "";

  async function maybeSendFullAlert({ listed, clanData, cwlGroup, spotsInfo, cwlMonth, currentState }) {
    if (!alertChannelId || !sendAlert) return;
    if (!currentState || !(currentState.lockedAt > 0) || currentState.fullAlertSentAt > 0) {
      return;
    }

    const alertKey = `${listed.tag}:${cwlMonth}`;
    if (sentAlertKeys.has(alertKey) || missedAlertKeys.has(alertKey)) {
      return;
    }

    // Evaluate pre-lock state (steps 1-3): skip alert if CWL already started or finished.
    const preLockState = evaluateClanState(clanData, spotsInfo, {
      cwlGroup: cwlGroup || null,
      cwlMonth,
      clanState: { ...currentState, lockedAt: null },
    });
    if (preLockState === "CWL started" || preLockState === "CWL finished") {
      return;
    }

    const displayName = sanitizeClanDisplayName(clanData.name || listed.name) || listed.tag;
    const checkTs = nowFn();
    if (checkTs - currentState.lockedAt > alertRetryWindowMs) {
      missedAlertKeys.add(alertKey);
      logger.warn(
        `Missed CWL full alert for ${displayName} (${spotsInfo.leagueLabel}): alert chat disconnected for over 10 minutes.`
      );
      return;
    }

    if (!isAlertChannelConnected(alertChannelId)) {
      return;
    }

    const alertText = `${displayName} (${spotsInfo.leagueLabel}) is full: ${spotsInfo.filled}/${spotsInfo.spots}. Time to close it and start CWL.`;
    const accepted = sendAlert(alertChannelId, alertText);
    if (accepted === false) {
      return;
    }
    sentAlertKeys.add(alertKey);

    const sentTs = nowFn();
    if (typeof store.markFullAlertSent === "function") {
      try {
        await store.markFullAlertSent(listed.tag, cwlMonth, sentTs);
        currentState.fullAlertSentAt = sentTs;
      } catch (err) {
        logger.warn(
          "Failed to persist full alert timestamp:",
          err && err.message ? err.message : String(err)
        );
      }
    } else {
      currentState.fullAlertSentAt = sentTs;
    }
  }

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
        if (typeof store.replaceBoard === "function") {
          try {
            await store.replaceBoard([], nowFn());
          } catch (err) {
            logger.warn("Failed to clear CWL board:", err && err.message ? err.message : String(err));
          }
        }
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

      const hasGetStates = typeof store.getClanStatesForMonth === "function";
      const hasSpotOverrides = typeof store.listClanSpotOverrides === "function";
      const [master1Th, statesResult, spotOverrides] = await Promise.all([
        getMaster1Th(),
        hasGetStates
          ? store.getClanStatesForMonth(cwlMonth).then(
              (states) => ({ ok: true, states }),
              () => ({ ok: false, states: [] })
            )
          : Promise.resolve({ ok: true, states: [] }),
        hasSpotOverrides
          ? store
              .listClanSpotOverrides()
              .then((loaded) => {
                lastKnownSpotOverrides = loaded || Object.create(null);
                return lastKnownSpotOverrides;
              })
              .catch((err) => {
                logger.warn(
                  "Failed to load clan spot overrides; preserving last known overrides:",
                  err && err.message ? err.message : String(err)
                );
                return lastKnownSpotOverrides;
              })
          : Promise.resolve(lastKnownSpotOverrides),
      ]);
      if (!statesResult.ok) {
        // Skip refresh silently when DB is unreachable (SPECS S8).
        return;
      }

      const stateByTag = new Map();
      for (const stateRow of statesResult.states) {
        stateByTag.set(stateRow.tag, stateRow);
      }

      const fetchedEntries = await mapWithConcurrency(
        listedClans,
        WATCHER_CLAN_CONCURRENCY,
        async (listed) => {
          const prev = cache.get(listed.tag) || null;
          let clanData = prev ? prev.clan : null;
          let clanOk = false;
          const prevFetchedAt = prev ? prev.fetchedAt : 0;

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

          return { listed, clanData, clanOk, cwlGroup, cwlOk, fetchedAt: prevFetchedAt };
        }
      );

      const boardEntries = [];
      for (let i = 0; i < fetchedEntries.length; i += 1) {
        const entry = fetchedEntries[i];
        const { listed, clanData, clanOk, cwlGroup, cwlOk } = entry;
        let { fetchedAt } = entry;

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

        if (clanData) {
          const spotsOverride =
            spotOverrides && Object.prototype.hasOwnProperty.call(spotOverrides, listed.tag)
              ? spotOverrides[listed.tag]
              : null;
          const spotsInfo = calculateSpots(clanData, leagueSpots, master1Th, spotsOverride);
          let currentState = stateByTag.get(listed.tag) || null;
          const alreadyLocked = Boolean(currentState && currentState.lockedAt > 0);

          if (clanOk && spotsInfo.isFull && !alreadyLocked && typeof store.lockClan === "function") {
            const lockTs = nowFn();
            try {
              await store.lockClan(listed.tag, cwlMonth, lockTs);
              currentState = {
                ...(currentState || {
                  tag: listed.tag,
                  cwlMonth,
                  fullAlertSentAt: null,
                  adminMark: null,
                }),
                lockedAt: lockTs,
              };
              stateByTag.set(listed.tag, currentState);
              logger.info(`Locked CWL clan for ${cwlMonth} (${spotsInfo.filled}/${spotsInfo.spots}).`);
            } catch (err) {
              logger.warn(
                "Failed to persist CWL clan lock:",
                err && err.message ? err.message : String(err)
              );
            }
          }

          await maybeSendFullAlert({
            listed,
            clanData,
            cwlGroup,
            spotsInfo,
            cwlMonth,
            currentState,
          });

          const evaluatedState = evaluateClanState(clanData, spotsInfo, {
            cwlGroup: cwlGroup || null,
            cwlMonth,
            clanState: currentState,
          });
          boardEntries.push({
            tag: listed.tag,
            name: sanitizeClanDisplayName(clanData.name || listed.name) || listed.tag,
            league: spotsInfo.leagueLabel,
            filled: spotsInfo.filled,
            spots: spotsInfo.spots,
            state: evaluatedState,
            cwlMonth,
            sortOrder: i,
            badgeUrl: clanData.badgeUrl || null,
          });
        }
      }

      if (typeof store.replaceBoard === "function") {
        try {
          await store.replaceBoard(boardEntries, nowFn());
        } catch (err) {
          logger.warn("Failed to persist CWL board:", err && err.message ? err.message : String(err));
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
  DEFAULT_ALERT_RETRY_WINDOW_MS,
  mapWithConcurrency,
  readMaster1ThSetting,
  createWatcher,
};
