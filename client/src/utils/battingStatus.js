export const hasRetiredHurtStatus = (batter) =>
  !batter?.isOut && String(batter?.dismissal || "").trim().toLowerCase() === "retired hurt";

export const isInactiveRetiredHurt = (batter) =>
  hasRetiredHurtStatus(batter) && batter?.isActive !== true;

export const isBatterUnavailableInRoster = (existingBatter) =>
  Boolean(existingBatter && !isInactiveRetiredHurt(existingBatter));

export const batterDisplayStatus = (batter) => {
  if (batter?.isOut) return batter.dismissal || "out";
  return hasRetiredHurtStatus(batter) ? "retired hurt (not out)" : "";
};
