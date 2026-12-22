const MAX_EVENT_SEVERITY = 20;

function severityForEvent(value, unitsPerSeverity = 1) {
  const quantity = Number(value);
  const unitSize = Number(unitsPerSeverity);
  if (!Number.isFinite(quantity) || quantity <= 0) return 1;
  if (!Number.isFinite(unitSize) || unitSize <= 0) {
    throw new Error("Event severity units must be a positive number.");
  }
  return Math.min(
    MAX_EVENT_SEVERITY,
    Math.max(1, Math.ceil(quantity / unitSize)),
  );
}

module.exports = { severityForEvent };
