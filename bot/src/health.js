// Health endpoints (/live, /health) and admin !status formatter (SPECS S14, SECURITY T10).

const TEN_MINUTES_MS = 10 * 60 * 1000;
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const SECURITY_HEADERS = {
  "Content-Type": "text/plain; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatIst(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "never";
  const d = new Date(ms + IST_OFFSET_MS);
  return (
    `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ` +
    `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} IST`
  );
}

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || parts.length > 0) parts.push(`${hours}h`);
  if (minutes > 0 || parts.length > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(" ");
}

function createHealth(deps = {}) {
  const nowFn = deps.now || Date.now;
  const startedAt = typeof deps.startedAt === "number" ? deps.startedAt : nowFn();
  const getChannelStates = deps.getChannelStates || (() => []);
  const getLastLoginFailure = deps.getLastLoginFailure || (() => null);
  const getLastIncomingAt = deps.getLastIncomingAt || (() => 0);
  const getTransportName = deps.getTransportName || (() => "");
  const getDatabaseState = deps.getDatabaseState || (() => ({ configured: false, ok: true, problemSince: 0 }));
  const getGameDataOldestAt = deps.getGameDataOldestAt || (() => ({ configured: false, oldestAt: 0 }));

  function evaluateHealth() {
    const now = nowFn();
    const uptimeMs = Math.max(0, now - startedAt);
    const pastStartupGrace = uptimeMs >= TEN_MINUTES_MS;
    const channels = getChannelStates();
    const lastLoginFailure = getLastLoginFailure();
    const db = getDatabaseState();

    const hasLoginRefused =
      channels.some((c) => Boolean(c.loginRefused) || c.status === "re-auth-needed") ||
      (channels.length === 0 && Boolean(lastLoginFailure));
    const hasStaleDisconnect =
      pastStartupGrace &&
      (channels.length === 0 ||
        channels.some(
          (c) => c.status !== "connected" && now - (c.since || startedAt) >= TEN_MINUTES_MS
        ));
    const hasDbProblem =
      pastStartupGrace &&
      Boolean(db.configured) &&
      !db.ok &&
      now - (db.problemSince || startedAt) >= TEN_MINUTES_MS;

    const ok = !hasLoginRefused && !hasStaleDisconnect && !hasDbProblem;
    const lastIncoming = getLastIncomingAt();
    const body = [
      `status: ${ok ? "ok" : "problem"}`,
      `uptime: ${formatDuration(uptimeMs)}`,
      `last incoming: ${lastIncoming > 0 ? formatIst(lastIncoming) : "none"}`,
    ].join("\n");

    return {
      ok,
      statusCode: ok ? 200 : 503,
      body,
    };
  }

  function sendText(res, statusCode, body, isHead, extraHeaders = {}) {
    res.writeHead(statusCode, { ...SECURITY_HEADERS, ...extraHeaders });
    res.end(isHead ? undefined : body);
  }

  function handleHttpRequest(req, res) {
    const method = (req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendText(res, 405, "Method Not Allowed", false, { Allow: "GET, HEAD" });
      return;
    }

    const isHead = method === "HEAD";
    let pathname = "/";
    try {
      pathname = new URL(req.url || "/", "http://localhost").pathname;
    } catch {
      sendText(res, 404, "Not Found", isHead);
      return;
    }

    if (pathname === "/" || pathname === "/live") {
      sendText(res, 200, "ok", isHead);
      return;
    }

    if (pathname === "/health") {
      const result = evaluateHealth();
      sendText(res, result.statusCode, result.body, isHead);
      return;
    }

    sendText(res, 404, "Not Found", isHead);
  }

  function formatChannelStateLabel(channel) {
    if (channel.loginRefused || channel.status === "re-auth-needed") {
      return "needs a new token";
    }
    if (channel.status === "connected") {
      return "connected";
    }
    return "reconnecting";
  }

  function formatStatusText() {
    const now = nowFn();
    const uptimeMs = Math.max(0, now - startedAt);
    const channels = getChannelStates();
    const loginFailure = getLastLoginFailure();
    const db = getDatabaseState();
    const gameData = getGameDataOldestAt();

    const lines = [];
    const transportName = String(getTransportName() || "");
    if (/^[a-z]{1,16}$/.test(transportName)) {
      lines.push(`Transport: ${transportName}`);
    }
    for (const channel of channels) {
      lines.push(
        `Chat ${channel.channelId}: ${formatChannelStateLabel(channel)} (since ${formatIst(channel.since)})`
      );
    }

    lines.push(`Uptime: ${formatDuration(uptimeMs)}`);
    lines.push(
      loginFailure
        ? `Last login failure: ${loginFailure.reason} (${formatIst(loginFailure.at)})`
        : "Last login failure: none"
    );

    if (!db.configured) {
      lines.push("Database: not set up");
    } else if (db.ok) {
      lines.push("Database: ok");
    } else {
      lines.push(`Database: problem since ${formatIst(db.problemSince)}`);
    }

    if (!gameData.configured) {
      lines.push("Game data: not set up");
    } else if (!gameData.oldestAt) {
      lines.push("Game data: no data yet");
    } else {
      lines.push(`Game data: ${formatDuration(Math.max(0, now - gameData.oldestAt))} old`);
    }

    return lines.join("\n");
  }

  return {
    evaluateHealth,
    handleHttpRequest,
    formatStatusText,
  };
}

module.exports = {
  TEN_MINUTES_MS,
  formatIst,
  formatDuration,
  createHealth,
};
