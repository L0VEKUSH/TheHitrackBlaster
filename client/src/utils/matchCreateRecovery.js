const STORAGE_PREFIX = "hitrack.pendingMatchCreate.v1.";
const OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TERMINAL_STATUSES = new Set(["completed", "deleted", "failed"]);
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const storageOf = (storage) => storage || globalThis.localStorage;
const normalizeAdminId = (adminId) => {
  const value = typeof adminId === "string" || typeof adminId === "number" ? String(adminId).trim() : "";
  return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : "";
};
const keyForAdmin = (adminId) => {
  const identity = normalizeAdminId(adminId);
  return identity ? `${STORAGE_PREFIX}${encodeURIComponent(identity)}` : null;
};

export const pendingMatchCreateStorageKey = (adminId) => keyForAdmin(adminId);

export const persistPendingMatchCreate = (operation, adminId, storage) => {
  const target = storageOf(storage);
  const storageKey = keyForAdmin(adminId);
  if (!storageKey) throw new Error("A stable authenticated administrator ID is required");
  if (!OPERATION_ID_PATTERN.test(String(operation?.operationId || ""))) {
    throw new Error("A valid create operation ID is required");
  }
  const record = {
    version: 1,
    operationId: String(operation.operationId).toLowerCase(),
    matchId: operation.matchId ? String(operation.matchId) : "",
    createdAt: operation.createdAt || new Date().toISOString(),
  };
  target.setItem(storageKey, JSON.stringify(record));
  return record;
};

export const readPendingMatchCreate = (adminId, storage, now = Date.now()) => {
  const storageKey = keyForAdmin(adminId);
  if (!storageKey) return { kind: "unavailable", reason: "administrator-identity-unavailable" };
  let raw;
  try { raw = storageOf(storage).getItem(storageKey); }
  catch { return { kind: "unavailable" }; }
  if (raw == null) return { kind: "none" };
  let record;
  try { record = JSON.parse(raw); }
  catch { return { kind: "invalid", reason: "malformed-json" }; }
  const createdAt = Date.parse(record?.createdAt || "");
  if (record?.version !== 1 || !OPERATION_ID_PATTERN.test(String(record?.operationId || "")) ||
      !Number.isFinite(createdAt) || (record.matchId != null && typeof record.matchId !== "string")) {
    return { kind: "invalid", reason: "invalid-fields" };
  }
  return {
    kind: "pending",
    operation: {
      operationId: String(record.operationId).toLowerCase(),
      matchId: record.matchId || "",
      createdAt: new Date(createdAt).toISOString(),
    },
    stale: now - createdAt > MAX_AGE_MS,
  };
};

export const clearPendingMatchCreate = (adminId, operationId, terminalStatus, storage) => {
  if (!TERMINAL_STATUSES.has(terminalStatus)) return false;
  const storageKey = keyForAdmin(adminId);
  if (!storageKey) return false;
  const pending = readPendingMatchCreate(adminId, storage);
  if (pending.kind !== "pending" || pending.operation.operationId !== String(operationId || "").toLowerCase()) return false;
  try {
    storageOf(storage).removeItem(storageKey);
    return true;
  } catch {
    return false;
  }
};

export const discardUnreservedMatchCreate = (adminId, operationId, confirmedStatus, storage) => {
  if (confirmedStatus !== "not-found") return false;
  const storageKey = keyForAdmin(adminId);
  if (!storageKey) return false;
  const pending = readPendingMatchCreate(adminId, storage);
  if (pending.kind !== "pending" || pending.operation.operationId !== String(operationId || "").toLowerCase()) return false;
  try {
    storageOf(storage).removeItem(storageKey);
    return true;
  } catch {
    return false;
  }
};

export const classifyMatchCreateOperationStatus = (response) => {
  const body = response?.data;
  const operation = body?.operation;
  const status = operation?.status;
  const operationId = operation?.operationId || body?.operationId || "";
  const matchId = operation?.matchId || body?.matchId || body?.match?._id || body?.match?.id || "";
  const claimStatus = operation?.claimStatus || "unknown";
  if (response?.status === 409 || ["MATCH_OPERATION_CONFLICT", "MATCH_OPERATION_ID_CONFLICT"].includes(body?.code)) {
    return {
      kind: "unresolved",
      status: "conflict",
      operationId: String(operationId),
      matchId: String(matchId),
      claimStatus,
    };
  }
  if (response?.status === 202 && body?.retryable === true && status === "pending") {
    return {
      kind: "retryable",
      status: "retryable",
      operationId: String(operationId),
      matchId: String(matchId),
      claimStatus,
    };
  }
  if (response?.status === 404 && body?.code === "MATCH_OPERATION_NOT_FOUND" && !matchId) {
    return {
      kind: "retryable",
      status: "not-found",
      operationId: String(operationId),
      matchId: "",
      claimStatus,
    };
  }
  const claimsResolved = claimStatus === "released" || claimStatus === "not-required";
  if (((status === "deleted" || status === "completed" || status === "failed") && claimsResolved)) {
    return { kind: "terminal", status, operationId: String(operationId), matchId: String(matchId), claimStatus };
  }
  return {
    kind: "unresolved",
    status: ["completed", "deleted", "failed"].includes(status) ? `${status}-coordination-pending` :
      status || (response?.status === 404 ? "not-found" : "uncertain"),
    operationId: String(operationId),
    matchId: String(matchId),
    claimStatus,
  };
};

export const reconcilePendingMatchCreate = async (operation, getOperationStatus) => {
  try {
    const response = await getOperationStatus(operation.operationId);
    const result = classifyMatchCreateOperationStatus(response);
    if (result.operationId && result.operationId.toLowerCase() !== operation.operationId.toLowerCase()) {
      return { kind: "unresolved", status: "operation-id-mismatch", operationId: operation.operationId, matchId: operation.matchId || "" };
    }
    return {
      ...result,
      operationId: result.operationId || operation.operationId,
      matchId: result.matchId || operation.matchId || "",
    };
  } catch (error) {
    if (error?.response) {
      const result = classifyMatchCreateOperationStatus(error.response);
      if (result.operationId && result.operationId.toLowerCase() !== operation.operationId.toLowerCase()) {
        return { kind: "unresolved", status: "operation-id-mismatch", operationId: operation.operationId, matchId: operation.matchId || "" };
      }
      if (result.kind === "retryable" || result.status === "conflict") {
        return {
          ...result,
          operationId: result.operationId || operation.operationId,
          matchId: result.matchId || operation.matchId || "",
        };
      }
    }
    return { kind: "unresolved", status: "unavailable", operationId: operation.operationId, matchId: operation.matchId || "" };
  }
};

export const createSubmissionBlocked = (pendingState) =>
  pendingState?.kind === "invalid" || pendingState?.kind === "unavailable" || pendingState?.kind === "pending";
