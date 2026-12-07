"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { prefixImageUrls } = require("../utils/imageUrlCompatibility");

const origin = "https://api.example.test";

test("converts only the historical regional S3 upload URL format", () => {
  const legacyUrl = "https://example-bucket.s3.ap-south-1.amazonaws.com/uploads/1700000000000-123456789.png";
  assert.equal(prefixImageUrls({ player: { photo: legacyUrl } }, origin).player.photo,
    `${origin}/uploads/1700000000000-123456789.png`);
});

test("keeps legacy URLs in unrelated description and notes fields unchanged", () => {
  const legacyUrl = "https://example-bucket.s3.ap-south-1.amazonaws.com/uploads/1700000000000-123456789.png";
  const normalized = prefixImageUrls({ description: legacyUrl, notes: [legacyUrl] }, origin);
  assert.equal(normalized.description, legacyUrl);
  assert.deepEqual(normalized.notes, [legacyUrl]);
});

test("converts nested image fields in objects and arrays without changing sibling values", () => {
  const legacyUrl = "https://example-bucket.s3.ap-south-1.amazonaws.com/uploads/1700000000000-123456789.png";
  const normalized = prefixImageUrls({
    description: "Keep this text",
    players: [
      { photo: legacyUrl, notes: legacyUrl },
      { avatar: legacyUrl, biography: "Plain text" },
    ],
    matches: [{ teamAFlag: legacyUrl, teamBFlag: legacyUrl, result: "Won" }],
  }, origin);

  assert.deepEqual(normalized, {
    description: "Keep this text",
    players: [
      { photo: `${origin}/uploads/1700000000000-123456789.png`, notes: legacyUrl },
      { avatar: `${origin}/uploads/1700000000000-123456789.png`, biography: "Plain text" },
    ],
    matches: [{
      teamAFlag: `${origin}/uploads/1700000000000-123456789.png`,
      teamBFlag: `${origin}/uploads/1700000000000-123456789.png`,
      result: "Won",
    }],
  });
});

test("keeps unrelated external image URLs unchanged", () => {
  const externalUrl = "https://images.example.org/player.jpg?size=large";
  assert.equal(prefixImageUrls({ photo: externalUrl }, origin).photo, externalUrl);
});

test("rejects S3 URLs outside the historical uploads image key format", () => {
  const invalidUrls = [
    "https://example-bucket.s3.ap-south-1.amazonaws.com/private/player.png",
    "https://s3.ap-south-1.amazonaws.com/example-bucket/uploads/1700000000000-123456789.png",
    "http://example-bucket.s3.ap-south-1.amazonaws.com/uploads/1700000000000-123456789.png",
    "https://example-bucket.s3.ap-south-1.amazonaws.com/uploads/1700000000000-123456789.png?signature=old",
    "https://example-bucket.s3.ap-south-1.amazonaws.com/uploads/%2e%2e%2fprivate.png",
    "https://bad host.s3.ap-south-1.amazonaws.com/uploads/1700000000000-123456789.png",
  ];
  invalidUrls.forEach((url) => {
    assert.equal(prefixImageUrls({ photo: url }, origin).photo, `${origin}/uploads/default.png`);
  });
});

test("continues to prefix new relative backend upload paths", () => {
  assert.equal(prefixImageUrls({ photo: "/uploads/new-image.webp" }, origin).photo,
    `${origin}/uploads/new-image.webp`);
});
