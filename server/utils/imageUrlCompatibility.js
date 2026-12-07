"use strict";

const isS3EndpointHost = (host) => host === "s3.amazonaws.com" ||
  (host.startsWith("s3.") && host.endsWith(".amazonaws.com")) ||
  /\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/i.test(host);

const IMAGE_URL_FIELDS = new Set([
  "photo",
  "avatar",
  "logo",
  "flag",
  "image",
  "imageUrl",
  "teamAFlag",
  "teamBFlag",
]);

const normalizeLegacyS3ImageUrl = (value, publicOrigin) => {
  const looksLikeS3Url = /^https?:\/\/[^/?#]*s3(?:[.-][^/?#]+)?\.amazonaws\.com(?=[:/?#]|$)/i.test(value);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return looksLikeS3Url ? `${publicOrigin}/uploads/default.png` : null;
  }

  const host = parsed.hostname.toLowerCase();
  if (!isS3EndpointHost(host)) return null;

  const supportedHost = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.s3\.[a-z0-9-]+\.amazonaws\.com$/i.test(host);
  const filename = parsed.pathname.match(/^\/uploads\/(\d+-\d+\.(?:jpe?g|png|webp))$/i)?.[1];
  const valid = parsed.protocol === "https:" && supportedHost && Boolean(filename) &&
    !parsed.username && !parsed.password && !parsed.port && !parsed.search && !parsed.hash;

  if (!valid) return `${publicOrigin}/uploads/default.png`;
  return `${publicOrigin}/uploads/${filename}`;
};

const prefixImageUrls = (body, publicOrigin, fieldName = null) => {
  if (!body) return body;
  if (typeof body === "string") {
    if (!IMAGE_URL_FIELDS.has(fieldName)) return body;
    if (body.startsWith("/uploads/")) return `${publicOrigin}${body}`;
    if (/^https?:\/\//i.test(body)) return normalizeLegacyS3ImageUrl(body, publicOrigin) || body;
    return body;
  }
  if (Array.isArray(body)) return body.map((item) => prefixImageUrls(item, publicOrigin, fieldName));
  if (typeof body !== "object") return body;
  if (typeof body.toJSON === "function") {
    return prefixImageUrls(body.toJSON(), publicOrigin, fieldName);
  }
  if (Object.prototype.toString.call(body) !== "[object Object]") return body;

  const normalized = {};
  for (const key of Object.keys(body)) {
    normalized[key] = prefixImageUrls(body[key], publicOrigin, key);
  }
  return normalized;
};

module.exports = { prefixImageUrls, normalizeLegacyS3ImageUrl };
