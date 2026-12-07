import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PLACEHOLDER, getImageUrl, handleImageError } from "./imageUtils.js";

const withBrowserOrigin = async (origin, run) => {
  const previousWindow = globalThis.window;
  globalThis.window = { location: { origin } };
  try {
    await run();
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
};

test("rewrites the legacy regional S3 upload URL to the backend delivery route", async () => {
  await withBrowserOrigin("https://api.example.test", () => {
    const legacyUrl = "https://example-bucket.s3.ap-south-1.amazonaws.com/uploads/1700000000000-123456789.png";
    assert.equal(
      getImageUrl(legacyUrl),
      "https://api.example.test/uploads/1700000000000-123456789.png",
    );
  });
});

test("leaves unrelated external image URLs unchanged", async () => {
  await withBrowserOrigin("https://api.example.test", () => {
    const externalUrl = "https://images.example.org/photos/player.jpg?size=large";
    assert.equal(getImageUrl(externalUrl), externalUrl);
  });
});

test("rejects S3 URLs outside the supported uploads key format", async () => {
  await withBrowserOrigin("https://api.example.test", () => {
    const invalidUrls = [
      "https://example-bucket.s3.ap-south-1.amazonaws.com/private/player.png",
      "https://s3.ap-south-1.amazonaws.com/example-bucket/uploads/1700000000000-123456789.png",
      "http://example-bucket.s3.ap-south-1.amazonaws.com/uploads/1700000000000-123456789.png",
      "https://example-bucket.s3.ap-south-1.amazonaws.com/uploads/1700000000000-123456789.png?signature=old",
      "https://example-bucket.s3.ap-south-1.amazonaws.com/uploads/%2e%2e%2fprivate.png",
      "https://bad host.s3.ap-south-1.amazonaws.com/uploads/1700000000000-123456789.png",
    ];

    invalidUrls.forEach((url) => {
      assert.equal(getImageUrl(url), "https://api.example.test/default.png");
    });
  });
});

test("preserves newly generated backend upload URLs without duplicate prefixes", async () => {
  await withBrowserOrigin("https://frontend.example.test", () => {
    const backendUrl = "https://api.example.test/uploads/1700000000000-123456789.webp";
    assert.equal(getImageUrl(backendUrl), backendUrl);
    assert.equal(getImageUrl("/uploads/player-1.png"), "https://frontend.example.test/uploads/player-1.png");
    assert.equal(getImageUrl("uploads/player-2.png"), "https://frontend.example.test/uploads/player-2.png");
  });
});

test("resolves missing, malformed, and unsafe values to the frontend-hosted placeholder", async () => {
  await withBrowserOrigin("https://frontend.example.test", () => {
    assert.equal(DEFAULT_PLACEHOLDER(), "https://frontend.example.test/default.png");
    for (const value of [null, undefined, "", "   ", "javascript:alert(1)", "https://"]) {
      assert.equal(getImageUrl(value), "https://frontend.example.test/default.png");
    }
    assert.equal(getImageUrl("/images/author.svg"), "https://frontend.example.test/images/author.svg");
  });
});

test("handleImageError prevents fallback loops and hides when placeholder fails", async () => {
  await withBrowserOrigin("https://frontend.example.test", () => {
    const img = {
      src: "https://api.example.test/uploads/missing.png",
      hidden: false,
      onerror: () => {},
      getAttribute: () => img.src,
    };

    handleImageError({ currentTarget: img });
    assert.equal(img.onerror, null);
    assert.equal(img.src, "https://frontend.example.test/default.png");
    assert.equal(img.hidden, false);

    // Calling again on placeholder hides image instead of re-requesting placeholder
    handleImageError({ currentTarget: img });
    assert.equal(img.hidden, true);
  });
});
