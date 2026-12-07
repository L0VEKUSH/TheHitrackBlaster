"use strict";

const { describe, test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const helmet = require("helmet");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { Readable } = require("node:stream");
const { createUploadRouter } = require("../routes/uploadRoutes");
const { mountUploadDelivery } = require("../routes/uploadDelivery");

const makeServer = (router, { uploadDir } = {}) => {
  const app = express();
  app.use("/api/upload", router);
  app.use("/uploads", router.imageDeliveryRouter);
  if (uploadDir) app.use("/uploads", express.static(uploadDir));
  app.use("/uploads", (_req, res) => res.status(404).json({ success: false, message: "Image not found" }));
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

const getImage = (url) => new Promise((resolve, reject) => {
  const req = http.get(url, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => resolve({
      statusCode: res.statusCode,
      headers: res.headers,
      body: Buffer.concat(chunks),
    }));
  });
  req.on("error", reject);
});

const s3Env = (extra = {}) => ({
  UPLOAD_S3_BUCKET: "test-bucket",
  AWS_REGION: "ap-south-1",
  AWS_ACCESS_KEY_ID: "test-key",
  AWS_SECRET_ACCESS_KEY: "test-secret",
  ...extra,
});

const makeS3Router = ({ uploadDir, getObject }) => {
  class MockPutObjectCommand {
    constructor(input) { this.input = input; }
  }
  class MockHeadObjectCommand {
    constructor(input) { this.input = input; }
  }
  class MockGetObjectCommand {
    constructor(input) { this.input = input; }
  }
  return createUploadRouter({
    env: s3Env(),
    uploadDir,
    s3Client: {
      send: async (command) => {
        if (command instanceof MockPutObjectCommand || command instanceof MockHeadObjectCommand) return {};
        return getObject(command.input);
      },
    },
    PutObjectCommand: MockPutObjectCommand,
    HeadObjectCommand: MockHeadObjectCommand,
    GetObjectCommand: MockGetObjectCommand,
    authMiddleware: (_req, _res, next) => next(),
  });
};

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

  test("uploads to private S3 and returns a backend URL after read access is confirmed", async () => {
    const putCommands = [];
    const headCommands = [];
    const getCommands = [];
    const bytes = Buffer.from("private-s3-image-bytes");
    class MockPutObjectCommand {
      constructor(input) {
        this.input = input;
      }
    }
    class MockGetObjectCommand {
      constructor(input) {
        this.input = input;
      }
    }
    class MockHeadObjectCommand {
      constructor(input) {
        this.input = input;
      }
    }
    const mockS3Client = {
      send: async (cmd) => {
        if (cmd instanceof MockPutObjectCommand) {
          putCommands.push(cmd.input);
          return {};
        }
        if (cmd instanceof MockHeadObjectCommand) {
          headCommands.push(cmd.input);
          return {};
        }
        getCommands.push(cmd.input);
        return { Body: Readable.from([bytes]), ContentLength: bytes.length };
      },
    };

    const router = createUploadRouter({
      env: s3Env(),
      uploadDir: tmpDir,
      s3Client: mockS3Client,
      PutObjectCommand: MockPutObjectCommand,
      HeadObjectCommand: MockHeadObjectCommand,
      GetObjectCommand: MockGetObjectCommand,
      authMiddleware: (_req, _res, next) => next(),
    });
    server = makeServer(router);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const res = await postImage(server);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    const imageUrl = new URL(res.body.imageUrl);
    assert.equal(imageUrl.origin, `http://127.0.0.1:${server.address().port}`);
    assert.match(imageUrl.pathname, /^\/uploads\/[0-9]+-[0-9]+\.png$/);
    assert.equal(putCommands.length, 1);
    assert.equal(putCommands[0].Bucket, "test-bucket");
    assert.match(putCommands[0].Key, /^uploads\/[0-9]+-[0-9]+\.png$/);
    assert.deepEqual(headCommands, [{ Bucket: "test-bucket", Key: putCommands[0].Key }]);
    assert.equal("ACL" in putCommands[0], false, "S3 objects stay private and use backend image delivery");
    assert.equal(fs.readdirSync(tmpDir).length, 0, "S3 upload should not write to local disk");

    const retrieved = await getImage(res.body.imageUrl);
    assert.equal(retrieved.statusCode, 200);
    assert.match(retrieved.headers["content-type"], /^image\/png/);
    assert.deepEqual(retrieved.body, bytes);
    assert.deepEqual(getCommands, [{ Bucket: "test-bucket", Key: `uploads/${path.basename(imageUrl.pathname)}` }]);
  });

  test("rejects per-object public ACL configuration for backend-delivered images", () => {
    assert.throws(() => createUploadRouter({
      env: s3Env({ UPLOAD_S3_ACL: "public-read" }),
      uploadDir: tmpDir,
      authMiddleware: (_req, _res, next) => next(),
    }), /UPLOAD_S3_ACL is unsupported/);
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
      HeadObjectCommand: class MockHeadObjectCommand {},
      GetObjectCommand: class MockGetObjectCommand {},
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
    server = makeServer(router, { uploadDir: tmpDir });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const bytes = Buffer.from("local-image-bytes");
    const res = await postImage(server, { filename: "local.jpg", mimetype: "image/jpeg", bytes });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    const imageUrl = new URL(res.body.imageUrl);
    assert.equal(imageUrl.origin, `http://127.0.0.1:${server.address().port}`);
    assert.match(imageUrl.pathname, /^\/uploads\/image-.*\.jpg$/);
    assert.equal(fs.readdirSync(tmpDir).length, 1);

    const retrieved = await getImage(res.body.imageUrl);
    assert.equal(retrieved.statusCode, 200);
    assert.match(retrieved.headers["content-type"], /^image\/jpeg/);
    assert.deepEqual(retrieved.body, bytes);
  });

  test("rejects incomplete S3 configuration instead of selecting local disk", () => {
    const incompleteConfigurations = [
      { UPLOAD_S3_BUCKET: "test-bucket" },
      { AWS_REGION: "ap-south-1" },
      { AWS_ACCESS_KEY_ID: "test-key" },
      { AWS_SECRET_ACCESS_KEY: "test-secret" },
      { UPLOAD_S3_BUCKET: "test-bucket", AWS_REGION: "ap-south-1", AWS_ACCESS_KEY_ID: "test-key" },
    ];
    incompleteConfigurations.forEach((env, index) => {
      const candidateDir = path.join(tmpDir, `must-not-be-created-${index}`);
      assert.throws(() => createUploadRouter({
        env,
        uploadDir: candidateDir,
        authMiddleware: (_req, _res, next) => next(),
      }), /Incomplete image storage configuration/);
      assert.equal(fs.existsSync(candidateDir), false);
    });
  });

  test("uses the runtime credential provider when bucket and region are complete without static keys", async () => {
    class MockPutObjectCommand {
      constructor(input) { this.input = input; }
    }
    class MockHeadObjectCommand {
      constructor(input) { this.input = input; }
    }
    class MockGetObjectCommand {
      constructor(input) { this.input = input; }
    }
    const commands = [];
    const router = createUploadRouter({
      env: { UPLOAD_S3_BUCKET: "test-bucket", AWS_REGION: "ap-south-1" },
      uploadDir: tmpDir,
      s3Client: { send: async (cmd) => { commands.push(cmd.input); return {}; } },
      PutObjectCommand: MockPutObjectCommand,
      HeadObjectCommand: MockHeadObjectCommand,
      GetObjectCommand: MockGetObjectCommand,
      authMiddleware: (_req, _res, next) => next(),
    });
    server = makeServer(router);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const res = await postImage(server);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(commands.length, 2);
    assert.equal(commands[0].Bucket, "test-bucket");
    assert.deepEqual(commands[1], { Bucket: commands[0].Bucket, Key: commands[0].Key });
  });

  test("does not report upload success when S3 read permission cannot be verified", async () => {
    class MockPutObjectCommand {}
    class MockHeadObjectCommand {}
    class MockGetObjectCommand {}
    let putCompleted = false;
    const router = createUploadRouter({
      env: s3Env(),
      uploadDir: tmpDir,
      s3Client: {
        send: async (cmd) => {
          if (cmd instanceof MockPutObjectCommand) {
            putCompleted = true;
            return {};
          }
          if (cmd instanceof MockHeadObjectCommand) {
            const error = new Error("read permission denied");
            error.name = "AccessDenied";
            throw error;
          }
          return {};
        },
      },
      PutObjectCommand: MockPutObjectCommand,
      HeadObjectCommand: MockHeadObjectCommand,
      GetObjectCommand: MockGetObjectCommand,
      authMiddleware: (_req, _res, next) => next(),
    });
    server = makeServer(router);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const res = await postImage(server);
    assert.equal(putCompleted, true);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.success, false);
    assert.equal(res.body.imageUrl, undefined);
    assert.equal(fs.readdirSync(tmpDir).length, 0);
  });

  test("falls back to a same-name local image only when the S3 object is missing", async () => {
    let s3Reads = 0;
    const router = makeS3Router({
      uploadDir: tmpDir,
      getObject: async () => {
        s3Reads += 1;
        const error = new Error("missing object");
        error.name = "NoSuchKey";
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      },
    });
    server = makeServer(router, { uploadDir: tmpDir });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const upload = await postImage(server);
    assert.equal(upload.statusCode, 200);
    const filename = path.basename(new URL(upload.body.imageUrl).pathname);
    const localBytes = Buffer.from("legacy-local-image");
    fs.writeFileSync(path.join(tmpDir, filename), localBytes);

    const retrieved = await getImage(upload.body.imageUrl);
    assert.equal(s3Reads, 1);
    assert.equal(retrieved.statusCode, 200);
    assert.match(retrieved.headers["content-type"], /^image\/png/);
    assert.deepEqual(retrieved.body, localBytes);
  });

  test("returns 404 when S3 and the same-name local image are both missing", async () => {
    const router = makeS3Router({
      uploadDir: tmpDir,
      getObject: async () => {
        const error = new Error("missing object");
        error.name = "NoSuchKey";
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      },
    });
    server = makeServer(router, { uploadDir: tmpDir });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const upload = await postImage(server);
    const retrieved = await getImage(upload.body.imageUrl);
    assert.equal(retrieved.statusCode, 404);
    assert.deepEqual(JSON.parse(retrieved.body.toString("utf8")), {
      success: false,
      message: "Image not found",
    });
  });

  test("does not fall back to local disk when S3 denies image access", async () => {
    let s3Reads = 0;
    const router = makeS3Router({
      uploadDir: tmpDir,
      getObject: async () => {
        s3Reads += 1;
        const error = new Error("permission denied");
        error.name = "AccessDenied";
        error.$metadata = { httpStatusCode: 403 };
        throw error;
      },
    });
    server = makeServer(router, { uploadDir: tmpDir });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const upload = await postImage(server);
    const filename = path.basename(new URL(upload.body.imageUrl).pathname);
    const localBytes = Buffer.from("must-not-be-served");
    fs.writeFileSync(path.join(tmpDir, filename), localBytes);

    const retrieved = await getImage(upload.body.imageUrl);
    assert.equal(s3Reads, 1);
    assert.equal(retrieved.statusCode, 502);
    assert.deepEqual(JSON.parse(retrieved.body.toString("utf8")), {
      success: false,
      message: "Image storage is temporarily unavailable",
    });
    assert.notDeepEqual(retrieved.body, localBytes);
  });

  test("does not treat a missing S3 bucket as a missing object eligible for local fallback", async () => {
    let s3Reads = 0;
    const router = makeS3Router({
      uploadDir: tmpDir,
      getObject: async () => {
        s3Reads += 1;
        const error = new Error("bucket does not exist");
        error.name = "NoSuchBucket";
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      },
    });
    server = makeServer(router, { uploadDir: tmpDir });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const upload = await postImage(server);
    const filename = path.basename(new URL(upload.body.imageUrl).pathname);
    fs.writeFileSync(path.join(tmpDir, filename), Buffer.from("must-not-be-served"));

    const retrieved = await getImage(upload.body.imageUrl);
    assert.equal(s3Reads, 1);
    assert.equal(retrieved.statusCode, 502);
    assert.equal(JSON.parse(retrieved.body.toString("utf8")).message,
      "Image storage is temporarily unavailable");
  });

  test("production upload middleware serves local matches, preserves explicit default image, and 404s other misses", async () => {
    let s3Reads = 0;
    const requestedKeys = [];
    const router = makeS3Router({
      uploadDir: tmpDir,
      getObject: async ({ Key }) => {
        s3Reads += 1;
        requestedKeys.push(Key);
        const error = new Error("missing object");
        error.name = "NoSuchKey";
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      },
    });
    const defaultBytes = Buffer.from("intentional-default-image");
    fs.writeFileSync(path.join(tmpDir, "default.png"), defaultBytes);

    // Use the same upload, S3-delivery, local-static, and final-404 composition
    // mounted by server.js, rather than the test server's simplified 404 tail.
    const app = express();
    app.use("/api/upload", router);
    mountUploadDelivery(app, router, tmpDir);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const upload = await postImage(server);
    const filename = path.basename(new URL(upload.body.imageUrl).pathname);
    const localBytes = Buffer.from("legacy-local-image");
    fs.writeFileSync(path.join(tmpDir, filename), localBytes);

    const localFallback = await getImage(upload.body.imageUrl);
    assert.equal(localFallback.statusCode, 200);
    assert.deepEqual(localFallback.body, localBytes);

    fs.unlinkSync(path.join(tmpDir, filename));
    const missing = await getImage(upload.body.imageUrl);
    assert.equal(missing.statusCode, 404);
    assert.deepEqual(JSON.parse(missing.body.toString("utf8")), {
      success: false,
      message: "Image not found",
    });

    const explicitDefault = await getImage(`http://127.0.0.1:${server.address().port}/uploads/default.png`);
    assert.equal(explicitDefault.statusCode, 200);
    assert.deepEqual(explicitDefault.body, defaultBytes);
    assert.equal(s3Reads, 3);
    assert.deepEqual(requestedKeys, [
      `uploads/${filename}`,
      `uploads/${filename}`,
      "uploads/default.png",
    ]);
  });

  test("upload delivery allows cross-origin image loading while Helmet keeps same-origin on API routes", async () => {
    const s3ObjectBytes = Buffer.from("s3-image-bytes");
    const router = makeS3Router({
      uploadDir: tmpDir,
      getObject: async ({ Key }) => {
        if (Key === "uploads/1700000000000-111111111.png") {
          return {
            ContentLength: s3ObjectBytes.length,
            Body: Readable.from(s3ObjectBytes),
          };
        }
        const error = new Error("missing object");
        error.name = "NoSuchKey";
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      },
    });
    fs.writeFileSync(path.join(tmpDir, "local-team.png"), Buffer.from("local-png"));

    const app = express();
    app.use(helmet());
    app.use("/api/upload", router);
    mountUploadDelivery(app, router, tmpDir);
    app.get("/api/health", (_req, res) => res.json({ status: "ok" }));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const s3Res = await getImage(`${base}/uploads/1700000000000-111111111.png`);
    assert.equal(s3Res.statusCode, 200);
    assert.equal(s3Res.headers["cross-origin-resource-policy"], "cross-origin");
    assert.equal(s3Res.headers["x-content-type-options"], "nosniff");
    assert.equal(s3Res.headers["x-frame-options"], "SAMEORIGIN");

    const localRes = await getImage(`${base}/uploads/local-team.png`);
    assert.equal(localRes.statusCode, 200);
    assert.equal(localRes.headers["cross-origin-resource-policy"], "cross-origin");

    const missingRes = await getImage(`${base}/uploads/does-not-exist.png`);
    assert.equal(missingRes.statusCode, 404);
    assert.equal(missingRes.headers["cross-origin-resource-policy"], "cross-origin");

    const apiRes = await getImage(`${base}/api/health`);
    assert.equal(apiRes.statusCode, 200);
    assert.equal(apiRes.headers["cross-origin-resource-policy"], "same-origin");
    assert.equal(apiRes.headers["x-content-type-options"], "nosniff");
    assert.equal(apiRes.headers["x-frame-options"], "SAMEORIGIN");
    assert.ok(apiRes.headers["content-security-policy"]);
  });
});
