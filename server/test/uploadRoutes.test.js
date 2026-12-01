"use strict";

const { describe, test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createUploadRouter } = require("../routes/uploadRoutes");

const makeServer = (router) => {
  const app = express();
  app.use("/api/upload", router);
  app.use((err, _req, res, _next) => {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  });
  return http.createServer(app);
};

const postImage = (server, { filename = "photo.png", mimetype = "image/png", bytes = Buffer.from("fake-png-data") } = {}) =>
  new Promise((resolve, reject) => {
    const boundary = "----HitRackTestBoundary12345";
    const header = Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="image"; filename="${filename}"\r\n` +
      `Content-Type: ${mimetype}\r\n\r\n`,
      "utf8"
    );
    const footer = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
    const body = Buffer.concat([header, bytes, footer]);

    const addr = server.address();
    const req = http.request({
      hostname: "127.0.0.1",
      port: addr.port,
      path: "/api/upload/image",
      method: "POST",
      headers: {
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        "Content-Length": body.length,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ statusCode: res.statusCode, body: JSON.parse(text) });
      });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });

const s3Env = (extra = {}) => ({
  UPLOAD_S3_BUCKET: "test-bucket",
  AWS_REGION: "ap-south-1",
  AWS_ACCESS_KEY_ID: "test-key",
  AWS_SECRET_ACCESS_KEY: "test-secret",
  ...extra,
});

describe("uploadRoutes: S3 and local upload handling (BUG-HT-03)", () => {
  let tmpDir;
  let server;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hitrack-upload-test-"));
  });

  afterEach(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("uploads successfully to S3 without requiring ACL when UPLOAD_S3_ACL is unset", async () => {
    const sentCommands = [];
    class MockPutObjectCommand {
      constructor(input) {
        this.input = input;
      }
    }
    const mockS3Client = {
      send: async (cmd) => {
        sentCommands.push(cmd.input);
        return {};
      },
    };

    const router = createUploadRouter({
      env: s3Env(),
      uploadDir: tmpDir,
      s3Client: mockS3Client,
      PutObjectCommand: MockPutObjectCommand,
      authMiddleware: (_req, _res, next) => next(),
    });
    server = makeServer(router);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const res = await postImage(server);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.match(res.body.imageUrl, /^https:\/\/test-bucket\.s3\.ap-south-1\.amazonaws\.com\/uploads\/.*\.png$/);
    assert.equal(sentCommands.length, 1);
    assert.equal("ACL" in sentCommands[0], false, "ACL must be omitted when UPLOAD_S3_ACL is not configured");
    assert.equal(fs.readdirSync(tmpDir).length, 0, "S3 upload should not write to local disk");
  });

  test("includes configured ACL when UPLOAD_S3_ACL is explicitly set", async () => {
    const sentCommands = [];
    class MockPutObjectCommand {
      constructor(input) {
        this.input = input;
      }
    }
    const mockS3Client = {
      send: async (cmd) => {
        sentCommands.push(cmd.input);
        return {};
      },
    };

    const router = createUploadRouter({
      env: s3Env({ UPLOAD_S3_ACL: "public-read" }),
      uploadDir: tmpDir,
      s3Client: mockS3Client,
      PutObjectCommand: MockPutObjectCommand,
      authMiddleware: (_req, _res, next) => next(),
    });
    server = makeServer(router);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const res = await postImage(server);
    assert.equal(res.statusCode, 200);
    assert.equal(sentCommands[0].ACL, "public-read");
  });

  test("returns 502 and does not create a local fallback file when S3 upload fails", async () => {
    class MockPutObjectCommand {
      constructor(input) {
        this.input = input;
      }
    }
    const mockS3Client = {
      send: async () => {
        throw new Error("AccessControlListNotSupported: bucket does not allow ACLs");
      },
    };

    const router = createUploadRouter({
      env: s3Env(),
      uploadDir: tmpDir,
      s3Client: mockS3Client,
      PutObjectCommand: MockPutObjectCommand,
      authMiddleware: (_req, _res, next) => next(),
    });
    server = makeServer(router);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const res = await postImage(server);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.success, false);
    assert.equal(res.body.message, "Failed to upload image to storage");
    assert.equal(fs.readdirSync(tmpDir).length, 0, "Failed S3 upload must not fall back to local disk");
  });

  test("continues writing to local disk when S3 is intentionally disabled", async () => {
    const router = createUploadRouter({
      env: {},
      uploadDir: tmpDir,
      authMiddleware: (_req, _res, next) => next(),
    });
    server = makeServer(router);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const res = await postImage(server, { filename: "local.jpg", mimetype: "image/jpeg" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.match(res.body.imageUrl, /^\/uploads\/image-.*\.jpg$/);
    assert.equal(fs.readdirSync(tmpDir).length, 1);
  });
});
