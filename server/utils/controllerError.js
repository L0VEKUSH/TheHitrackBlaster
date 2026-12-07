const safeDiagnostic = (value) => {
  if (typeof value !== "string" && typeof value !== "number") return "unknown";
  return String(value).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40) || "unknown";
};

const sendInternalError = (res, context, error) => {
  console.error(
    `${context} failed (name=${safeDiagnostic(error?.name)}, code=${safeDiagnostic(error?.code)})`
  );
  return res.status(500).json({ success: false, message: "Internal server error" });
};

module.exports = { sendInternalError };
