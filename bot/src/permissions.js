// Admin authorization by BAND user number (SPECS S2, FR-05, SECURITY T4).
// Static env admins (ADMIN_USER_NOS) are permanent; dynamic DB admins (bot.admins) layer on top.

function createPermissions(adminUserNos = []) {
  const staticAdminSet = new Set();
  const dynamicAdminSet = new Set();

  if (Array.isArray(adminUserNos)) {
    for (const entry of adminUserNos) {
      if (typeof entry === "number" && Number.isSafeInteger(entry) && entry > 0) {
        staticAdminSet.add(entry);
      }
    }
  }

  function isAdmin(userNo) {
    try {
      if (typeof userNo !== "number") return false;
      if (!Number.isSafeInteger(userNo) || userNo <= 0) return false;
      return staticAdminSet.has(userNo) || dynamicAdminSet.has(userNo);
    } catch {
      return false;
    }
  }

  function addDynamicAdmin(userNo) {
    if (typeof userNo !== "number" || !Number.isSafeInteger(userNo) || userNo <= 0) {
      return false;
    }
    dynamicAdminSet.add(userNo);
    return true;
  }

  function loadDynamicAdmins(userNos = [], { replace = false } = {}) {
    if (replace) dynamicAdminSet.clear();
    let loaded = 0;
    if (!Array.isArray(userNos)) return loaded;
    for (const entry of userNos) {
      if (typeof entry === "number" && Number.isSafeInteger(entry) && entry > 0) {
        dynamicAdminSet.add(entry);
        loaded += 1;
      }
    }
    return loaded;
  }

  return {
    isAdmin,
    addDynamicAdmin,
    loadDynamicAdmins,
  };
}

module.exports = { createPermissions };
