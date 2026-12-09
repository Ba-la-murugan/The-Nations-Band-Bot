// Understands the BAND chat wire format: how to read one incoming frame and
// how to build an outgoing chat message. The only side effect is a DEBUG log
// for frames we do not recognise.
let defaultLogger = null;
function getLogger() {
  if (!defaultLogger) {
    try {
      defaultLogger = require("../logger");
    } catch {
      defaultLogger = { debug() {}, info() {}, warn() {}, error() {} };
    }
  }
  return defaultLogger;
}

// Frame ids we deliberately ignore (heartbeat / keepalive / server ack).
const SILENT = new Set(["0", "100000", "19002"]);
const MAX_FRAME_BYTES = 65536;
const MAX_CHAT_TEXT_LENGTH = 10000;
const MAX_CHANNEL_ID_LENGTH = 128;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const DIGITS_RE = /^\d+$/;

function sanitizeLogCmd(cmd) {
  return String(cmd).replace(CONTROL_CHARS_RE, "").slice(0, 32);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Read one raw WebSocket frame and classify it.
// Returns one of:
//   { type: "ignore" }                                  -> heartbeat / ack
//   { type: "auth", sid }                               -> login reply
//   { type: "chat", channelId, text, userNo, msgTid }   -> a real chat message
//   { type: "other" }                                   -> anything else
function decode(raw, log = getLogger()) {
  if (raw === null || raw === undefined) {
    log.debug("[RAW] unreadable frame");
    return { type: "other" };
  }

  if (Buffer.isBuffer(raw) && raw.byteLength > MAX_FRAME_BYTES) {
    log.debug("[RAW] oversized frame ignored");
    return { type: "other" };
  }

  let rawText;
  try {
    rawText = typeof raw === "string" ? raw : raw.toString("utf8");
  } catch {
    log.debug("[RAW] unreadable frame");
    return { type: "other" };
  }

  if (typeof rawText !== "string" || Buffer.byteLength(rawText, "utf8") > MAX_FRAME_BYTES) {
    log.debug("[RAW] oversized frame ignored");
    return { type: "other" };
  }

  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch {
    // Never log raw frame contents — they can contain messages or credentials.
    log.debug("[RAW] invalid JSON frame");
    return { type: "other" };
  }

  if (!isPlainObject(msg)) {
    log.debug("[RAW] JSON frame is not an object");
    return { type: "other" };
  }

  const cmd = msg.cmd === undefined || msg.cmd === null ? "" : String(msg.cmd);

  // Heartbeat / keepalive / server acknowledgement — ignore silently.
  if (SILENT.has(cmd)) return { type: "ignore" };

  // Reply to our cmd 100 login frame. Carries the session sid we must attach
  // to every outgoing message. Never log the sid — the logger redacts it.
  if (cmd === "10100") {
    const sid = isPlainObject(msg.bdy) ? msg.bdy.sid : undefined;
    return {
      type: "auth",
      sid: typeof sid === "string" && sid.length > 0 && sid.length <= 4096 ? sid : undefined,
    };
  }

  // Incoming chat message. Older captures use outer cmd "band" with inner
  // bdy.cmd 29001; the current BAND client sends top-level cmd 93001.
  const hasBody = isPlainObject(msg.bdy);
  const isLegacyChat = msg.cmd === "band" && hasBody && String(msg.bdy.cmd) === "29001";
  const isCurrentChat = cmd === "93001" && hasBody;
  if (isLegacyChat || isCurrentChat) {
    const bdy = msg.bdy;
    const rawChannelId = bdy.ct ?? bdy.cid ?? msg.cid;
    const channelId =
      typeof rawChannelId === "string" || typeof rawChannelId === "number"
        ? String(rawChannelId)
        : "";
    const isDecimalUserNo =
      typeof bdy.uno === "number" ||
      (typeof bdy.uno === "string" && DIGITS_RE.test(bdy.uno));
    const userNo = isDecimalUserNo ? Number(bdy.uno) : NaN;

    // BAND is an external trust boundary. Ignore malformed chat frames before
    // they reach the router rather than letting unexpected types crash it.
    if (
      channelId.length === 0 ||
      channelId.length > MAX_CHANNEL_ID_LENGTH ||
      CONTROL_CHARS_RE.test(channelId) ||
      typeof bdy.msg !== "string" ||
      bdy.msg.length === 0 ||
      bdy.msg.length > MAX_CHAT_TEXT_LENGTH ||
      !Number.isSafeInteger(userNo) ||
      userNo <= 0
    ) {
      log.debug("[CHAT] ignored malformed frame for cmd:" + sanitizeLogCmd(cmd));
      return { type: "other" };
    }

    let mentionMarkup = null;
    if (typeof bdy.extras === "string") {
      try {
        const parsedExtras = JSON.parse(bdy.extras);
        if (isPlainObject(parsedExtras) && typeof parsedExtras.mention === "string") {
          mentionMarkup = parsedExtras.mention;
        }
      } catch {
        mentionMarkup = null;
      }
    }

    const mentionSet = new Set();
    if (Array.isArray(bdy.mentionUserNoList)) {
      for (const rawId of bdy.mentionUserNoList) {
        if (mentionSet.size >= 20) break;
        const isDigits =
          typeof rawId === "number" || (typeof rawId === "string" && DIGITS_RE.test(rawId));
        const parsedId = isDigits ? Number(rawId) : NaN;
        if (Number.isSafeInteger(parsedId) && parsedId > 0) {
          mentionSet.add(parsedId);
        }
      }
    }
    if (typeof mentionMarkup === "string" && mentionMarkup.length > 0 && mentionMarkup.length <= 4096) {
      for (const m of mentionMarkup.matchAll(/(?:user_no|uno)\s*=\s*"?(\d{1,15})"?/gi)) {
        if (mentionSet.size >= 20) break;
        const parsedId = Number(m[1]);
        if (Number.isSafeInteger(parsedId) && parsedId > 0) {
          mentionSet.add(parsedId);
        }
      }
    }

    return {
      type: "chat",
      channelId,
      text: bdy.msg,
      userNo,
      msgTid: bdy.msgTid,
      mentionMarkup,
      mentionUserNos: Array.from(mentionSet),
    };
  }

  // Log frame type only. Bodies can contain private messages or credentials.
  log.debug("[OTHER] cmd:" + sanitizeLogCmd(cmd));
  return { type: "other" };
}

// Build the cmd 100 login frame. BAND closes the socket after ~10s of silence
// if this is not the first thing we send. The server answers with cmd 10100,
// which carries the session sid used by every later message.
function encodeAuthHandshake(channelId, uno, authToken) {
  return {
    ver: "3",
    cmd: 100,
    svcid: "band",
    cid: channelId,
    sid: null,
    bdy: {
      uno: uno,
      devType: 2001,
      accTkn: JSON.stringify({ authTokenValue: authToken }),
      auth: "SEND",
      libVer: "1.0.2",
      osVer: "Windows/10",
      devName: "Google Chrome/152.0.0.0",
      locale: "en-US",
      timezone: "Asia/Calcutta",
      clientId: "d57e65ca-c739-4eba-b1ed-4986be571278",
      windowId: "c1d7de80-6ab8-44a4-aef0-588297c8f193",
    },
    tid: 1,
  };
}

// Build a cmd 9002 subscribe frame. BAND only pushes chat events to a socket
// that has asked for them; the real client sends type 1 and type 3 right
// after the 10100 auth reply.
function encodeSubscribe(sid, type, tid, channelId) {
  const payload = {
    ver: "3",
    cmd: 9002,
    sid: sid,
    bdy: {
      type: type,
    },
    tid: tid,
  };

  if (channelId !== undefined) {
    payload.cid = channelId;
  }

  return payload;
}

// Build the outgoing chat payload. Supports optional mention metadata.
function encodeChatMessage(channelId, text, sid, tid, msgTid, options = {}) {
  const extrasObj = { language: "en" };
  if (options && typeof options.mention === "string" && options.mention.length > 0) {
    extrasObj.mention = options.mention;
  }

  const mentionList =
    options && Array.isArray(options.mentionUserNoList) && options.mentionUserNoList.length > 0
      ? options.mentionUserNoList
      : null;

  return {
    ver: "3",
    cmd: 3001,
    svcid: "band",
    cid: channelId,
    sid: sid,
    tid: tid,
    bdy: {
      msg: text,
      msgTypeCode: 1,
      mentionUserNoList: mentionList,
      extras: JSON.stringify(extrasObj),
      msgTid: msgTid,
    },
  };
}

module.exports = {
  MAX_FRAME_BYTES,
  MAX_CHAT_TEXT_LENGTH,
  decode,
  encodeAuthHandshake,
  encodeSubscribe,
  encodeChatMessage,
};
