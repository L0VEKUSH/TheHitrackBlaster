import { test } from "node:test";
import assert from "node:assert/strict";
import { getImageUrl } from "./imageUtils.js";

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
      assert.equal(getImageUrl(url), "https://api.example.test/uploads/default.png");
    });
  });
});

test("preserves newly generated backend upload URLs", async () => {
  await withBrowserOrigin("https://frontend.example.test", () => {
    const backendUrl = "https://api.example.test/uploads/1700000000000-123456789.webp";
    assert.equal(getImageUrl(backendUrl), backendUrl);
  });
});
