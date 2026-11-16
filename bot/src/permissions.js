// Admin authorization by BAND user number (SPECS S2, FR-05, SECURITY T4).

function createPermissions(adminUserNos = []) {
  const adminSet = new Set();
  if (Array.isArray(adminUserNos)) {
    for (const entry of adminUserNos) {
      if (typeof entry === "number" && Number.isSafeInteger(entry) && entry > 0) {
        adminSet.add(entry);
      }
    }
  }

  function isAdmin(userNo) {
    try {
      if (typeof userNo !== "number") return false;
      if (!Number.isSafeInteger(userNo) || userNo <= 0) return false;
      return adminSet.has(userNo);
    } catch {
      return false;
    }
  }

  return {
    isAdmin,
  };
}

module.exports = { createPermissions };
