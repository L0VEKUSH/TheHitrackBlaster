// src/utils/imageUtils.js

// Returns an absolute URL for images served from the Express backend,
// or the frontend-hosted placeholder (/default.png) when missing/invalid.

const BACKEND_UPLOAD_PREFIX = "/uploads/";

const getFrontendOrigin = () => (
  typeof window !== "undefined" && typeof window.location?.origin === "string"
    ? window.location.origin
    : ""
);

const getPublicOrigin = () => {
  const rawApiUrl = import.meta.env?.VITE_API_URL;
  if (typeof rawApiUrl !== "string" || rawApiUrl.trim() === "") {
    return getFrontendOrigin();
  }

  try {
    const normalized = rawApiUrl.trim().replace(/\/$|\/api$/i, "");
    const u = new URL(normalized);
    return u.origin;
  } catch {
    return getFrontendOrigin();
  }
};

export const DEFAULT_PLACEHOLDER = () => `${getFrontendOrigin()}/default.png`;

const classifyLegacyS3Url = (value) => {
  const looksLikeS3Url = /^https?:\/\/[^/?#]*s3(?:[.-][^/?#]+)?\.amazonaws\.com(?=[:/?#]|$)/i.test(value);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { isS3: looksLikeS3Url, valid: false };
  }

  const host = parsed.hostname.toLowerCase();
  const isS3 = host === "s3.amazonaws.com" ||
    (host.startsWith("s3.") && host.endsWith(".amazonaws.com")) ||
    /\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/i.test(host);
  if (!isS3) return { isS3: false, valid: false };

  // This is the exact regional virtual-host URL form previously emitted by
  // uploadRoutes. Only its generated uploads/<timestamp>-<random> image keys
  // are eligible for rewriting to the private backend delivery route.
  const supportedHost = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.s3\.[a-z0-9-]+\.amazonaws\.com$/i.test(host);
  const filename = parsed.pathname.match(/^\/uploads\/(\d+-\d+\.(?:jpe?g|png|webp))$/i)?.[1];
  const valid = parsed.protocol === "https:" && supportedHost && Boolean(filename) &&
    !parsed.username && !parsed.password && !parsed.port && !parsed.search && !parsed.hash;

  return { isS3: true, valid, filename: valid ? filename : null };
};

export function getImageUrl(input) {
  if (!input || typeof input !== "string") return DEFAULT_PLACEHOLDER();

  const s = input.trim();
  if (!s) return DEFAULT_PLACEHOLDER();

  // Absolute HTTP(S) URL
  if (/^https?:\/\//i.test(s)) {
    const legacyS3 = classifyLegacyS3Url(s);
    if (legacyS3.isS3) {
      if (!legacyS3.valid) return DEFAULT_PLACEHOLDER();
      return `${getPublicOrigin()}${BACKEND_UPLOAD_PREFIX}${legacyS3.filename}`;
    }
    try {
      const parsed = new URL(s);
      if (!parsed.hostname) return DEFAULT_PLACEHOLDER();
      return s;
    } catch {
      return DEFAULT_PLACEHOLDER();
    }
  }

  // Reject non-HTTP schemes (e.g. javascript:, data:, vbscript:)
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    return DEFAULT_PLACEHOLDER();
  }

  // Backend relative path: /uploads/...
  if (s.startsWith("/uploads/")) {
    return `${getPublicOrigin()}${s}`;
  }

  // Backend relative path without leading slash: uploads/...
  if (s.startsWith("uploads/")) {
    return `${getPublicOrigin()}/${s}`;
  }

  // Raw filename (e.g. "player.png")
  if (!s.includes("/")) {
    return `${getPublicOrigin()}${BACKEND_UPLOAD_PREFIX}${s}`;
  }

  // Frontend static public path (e.g. "/default.png", "/images/author.svg")
  if (s.startsWith("/")) {
    return `${getFrontendOrigin()}${s}`;
  }

  return DEFAULT_PLACEHOLDER();
}

export function handleImageError(event, { hideOnFallback = false } = {}) {
  const img = event?.currentTarget;
  if (!img) return;
  img.onerror = null;

  const placeholder = DEFAULT_PLACEHOLDER();
  const currentAttr = typeof img.getAttribute === "function" ? img.getAttribute("src") : "";
  if (hideOnFallback || img.src === placeholder || currentAttr === "/default.png") {
    img.hidden = true;
    return;
  }
  img.src = placeholder;
}

