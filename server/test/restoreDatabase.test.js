"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { Readable } = require("node:stream");
const { test } = require("node:test");
const {
  parseArgs,
  parseMongoUri,
  inspectDumpPath,
  verifyManifest,
  validateArchiveStructure,
  createRestoreSnapshot,
  finalizeRestoreSnapshot,
  assertSnapshotUnchanged,
  buildRestoreOptions,
  main
} = require("../scripts/restoreDatabase");

const MONGO_URI = "mongodb://restore-user:never-log-this@localhost/hitrack_prod?authSource=admin";
const archiveSignature = Buffer.from([0x6d, 0x2e, 0x99, 0x81]);

const createArchiveBytes = () => {
  const intValue = Buffer.alloc(4);
  intValue.writeInt32LE(1);
  const intElement = Buffer.concat([
    Buffer.from([0x10]),
    Buffer.from("concurrent_collections\0"),
    intValue
  ]);
  const stringElement = (key, value) => {
    const stringValue = Buffer.from(value);
    const length = Buffer.alloc(4);
    length.writeInt32LE(stringValue.length + 1);
    return Buffer.concat([
      Buffer.from([0x02]),
      Buffer.from(`${key}\0`),
      length,
      stringValue,
      Buffer.from([0])
    ]);
  };
  const body = Buffer.concat([
    intElement,
    stringElement("version", "0.1"),
    stringElement("server_version", "8.0.0"),
    stringElement("tool_version", "100.0.0")
  ]);
  const documentLength = Buffer.alloc(4);
  documentLength.writeInt32LE(body.length + 5);
  const bsonHeader = Buffer.concat([documentLength, body, Buffer.from([0])]);
  return Buffer.concat([archiveSignature, bsonHeader, Buffer.from("archive-payload")]);
};

const createDump = ({ withManifest = true } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hitrack-restore-test-"));
  const dump = path.join(root, "dump");
  fs.mkdirSync(path.join(dump, "hitrack_prod"), { recursive: true });
  const bson = path.join(dump, "hitrack_prod", "matches.bson");
  fs.writeFileSync(bson, "dump data");
  if (withManifest) {
    const digest = crypto.createHash("sha256").update(fs.readFileSync(bson)).digest("hex");
    fs.writeFileSync(path.join(dump, "manifest.json"), JSON.stringify({
      files: { "hitrack_prod/matches.bson": digest }
    }));
  }
  return { root, dump, bson };
};

const captureOutput = async (callback) => {
  const lines = [];
  const originals = { log: console.log, warn: console.warn, error: console.error };
  for (const method of Object.keys(originals)) {
    console[method] = (...args) => lines.push(args.join(" "));
  }
  try {
    const result = await callback();
    return { result, output: lines.join("\n") };
  } finally {
    Object.assign(console, originals);
  }
};

const runMain = (args, mongoUri, execute) => {
  const dumpIndex = args.indexOf("--dump");
  const tempRoot = path.dirname(args[dumpIndex + 1]);
  return main(args, mongoUri, execute, { tempRoot });
};

test("restore parser rejects missing confirmation and target database", () => {
  const { root, dump } = createDump();
  try {
    assert.throws(
      () => buildRestoreOptions(parseArgs(["--dump", dump, "--target-db", "hitrack_recovery"]), MONGO_URI),
      /explicit --confirm/
    );
    assert.throws(
      () => buildRestoreOptions(parseArgs(["--dump", dump, "--confirm"]), MONGO_URI),
      /explicit target database/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MongoDB URI parser accepts valid standard and authenticated forms", () => {
  const standard = parseMongoUri("mongodb://localhost/hitrack?retryWrites=true&w=majority");
  assert.equal(standard.configuredDatabase, "hitrack");
  assert.equal(standard.parsed.searchParams.get("retryWrites"), "true");

  const ipv6 = parseMongoUri("mongodb://[::1]:27017/hitrack");
  assert.equal(ipv6.configuredDatabase, "hitrack");
  assert.equal(ipv6.parsed.hosts.length, 1);

  const replicaSet = parseMongoUri(
    "mongodb://host1.example:27017,host2.example:27017/hitrack?replicaSet=rs0"
  );
  assert.equal(replicaSet.configuredDatabase, "hitrack");
  assert.equal(replicaSet.parsed.hosts.length, 2);

  const authenticated = parseMongoUri(
    "mongodb+srv://restore%40user:p%40ss%3Aword@cluster.example/hitrack_prod?authSource=admin"
  );
  assert.equal(authenticated.configuredDatabase, "hitrack_prod");
  assert.equal(authenticated.parsed.username, "restore%40user");
  assert.equal(authenticated.parsed.searchParams.get("authSource"), "admin");
});

test("MongoDB URI parser rejects malformed, ambiguous, and invalidly encoded database paths", () => {
  for (const uri of [
    "mongodb://localhost/hitrack/extra",
    "mongodb://localhost//hitrack",
    "mongodb://localhost:bad/hitrack",
    "mongodb://localhost/hitrack%2Fextra",
    "mongodb://localhost/hitrack%",
    "mongodb://localhost/%2E%2E"
  ]) {
    assert.throws(() => parseMongoUri(uri), /MONGO_URI/);
  }
});

test("non-production restore targets must clearly identify recovery, staging, or test databases", () => {
  const { root, dump } = createDump();
  try {
    assert.throws(
      () => buildRestoreOptions(parseArgs([
        "--dump", dump, "--target-db", "hitrack", "--confirm"
      ]), MONGO_URI),
      /clearly named for recovery, staging, or testing/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("invalid database names and mismatched production opt-ins fail closed", () => {
  const { root, dump } = createDump();
  try {
    for (const invalidTarget of ["hitrack/recovery", "hitrack.recovery", "hitrack\\recovery"]) {
      assert.throws(() => buildRestoreOptions(parseArgs([
        "--dump", dump, "--target-db", invalidTarget, "--confirm"
      ]), MONGO_URI), /Target database name/);
    }

    assert.throws(() => buildRestoreOptions(parseArgs([
      "--dump", dump, "--target-db", "hitrack_other", "--confirm",
      "--allow-production", "--confirm-production"
    ]), MONGO_URI), /only valid when the target exactly matches/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("production target is blocked unless both separate opt-ins are present", () => {
  const { root, dump } = createDump();
  try {
    const withoutProductionOptIn = parseArgs([
      "--dump", dump, "--target-db", "hitrack_prod", "--confirm"
    ]);
    assert.throws(
      () => buildRestoreOptions(withoutProductionOptIn, MONGO_URI),
      /both --allow-production and --confirm-production/
    );

    const missingSecondConfirmation = parseArgs([
      "--dump", dump, "--target-db", "hitrack_prod", "--confirm", "--allow-production"
    ]);
    assert.throws(
      () => buildRestoreOptions(missingSecondConfirmation, MONGO_URI),
      /both --allow-production and --confirm-production/
    );

    const fullyConfirmed = parseArgs([
      "--dump", dump, "--target-db", "hitrack_prod", "--confirm",
      "--allow-production", "--confirm-production"
    ]);
    assert.equal(buildRestoreOptions(fullyConfirmed, MONGO_URI).productionTarget, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restore database target is explicitly substituted without printing connection secrets", async () => {
  const { root, dump } = createDump();
  try {
    const { result, output } = await captureOutput(() => runMain([
      "--dump", dump, "--target-db", "hitrack_recovery", "--dry-run"
    ], MONGO_URI, () => {
      throw new Error("mongorestore must not be executed by this test");
    }));
    assert.equal(result, 0);
    assert.match(output, /Dry run complete/);
    assert.doesNotMatch(output, /restore-user|never-log-this|mongodb:\/\//);

    const restore = buildRestoreOptions(parseArgs([
      "--dump", dump, "--target-db", "hitrack_recovery", "--confirm"
    ]), MONGO_URI);
    const targetUri = new URL(restore.restoreArgs[1]);
    assert.equal(targetUri.pathname, "/hitrack_recovery");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dry run validates directory structure and never invokes the restore executor", async () => {
  const { root, dump } = createDump();
  let executed = false;
  try {
    const result = await runMain([
      "--dump", dump, "--target-db", "hitrack_recovery", "--dry-run"
    ], MONGO_URI, () => {
      executed = true;
      throw new Error("must not execute");
    });
    assert.equal(result, 0);
    assert.equal(executed, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("invalid dump paths and malformed dump structures fail closed", () => {
  const { root } = createDump();
  try {
    assert.throws(() => inspectDumpPath(path.join(root, "missing")), /does not exist/);
    const empty = path.join(root, "empty");
    fs.mkdirSync(empty);
    assert.throws(() => inspectDumpPath(empty), /must contain BSON files/);
    assert.throws(() => inspectDumpPath(root), /must contain BSON files/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("operator-selected dump roots may be outside the default backup directory", () => {
  const { root, dump } = createDump();
  try {
    assert.equal(inspectDumpPath(dump).resolvedPath, fs.realpathSync(dump));
    assert.equal(path.win32.isAbsolute(dump), true);
    assert.equal(
      path.relative(path.resolve(__dirname, "..", "backups"), inspectDumpPath(dump).resolvedPath)
        .startsWith(".."),
      true
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("drive-relative dump roots fail closed when no such local dump exists", () => {
  const driveRelativePath = `C:hitrack-missing-${crypto.randomBytes(6).toString("hex")}`;
  assert.throws(() => inspectDumpPath(driveRelativePath), /does not exist/);
});

test("available directory checksum manifests are verified and mismatches refused", async () => {
  const { root, dump, bson } = createDump();
  try {
    const digest = crypto.createHash("sha256").update(fs.readFileSync(bson)).digest("hex");
    fs.writeFileSync(path.join(dump, "manifest.json"), JSON.stringify({
      files: { "hitrack_prod/matches.bson": digest }
    }));
    const inspected = inspectDumpPath(dump);
    assert.equal(await verifyManifest(inspected), true);

    fs.writeFileSync(path.join(dump, "manifest.json"), JSON.stringify({
      files: { "hitrack_prod/matches.bson": "0".repeat(64) }
    }));
    await assert.rejects(verifyManifest(inspected), /checksum does not match/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("manifest paths reject traversal, drive, UNC, and drive-relative paths", async () => {
  const { root, dump } = createDump({ withManifest: false });
  try {
    const inspected = inspectDumpPath(dump);
    for (const relativePath of [
      "../outside.bson",
      "..\\outside.bson",
      "C:\\outside.bson",
      "C:outside.bson",
      "\\\\server\\share\\outside.bson"
    ]) {
      fs.writeFileSync(path.join(dump, "manifest.json"), JSON.stringify({
        files: { [relativePath]: "0".repeat(64) }
      }));
      await assert.rejects(verifyManifest(inspected), /invalid path/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("missing manifest requires an explicit unverified-dump override", async () => {
  const { root, dump } = createDump({ withManifest: false });
  try {
    const inspected = inspectDumpPath(dump);
    assert.equal(await verifyManifest(inspected), false);

    const withoutOverride = await runMain([
      "--dump", dump, "--target-db", "hitrack_recovery", "--dry-run"
    ], MONGO_URI, () => {
      throw new Error("dry run must not execute mongorestore");
    });
    assert.equal(withoutOverride, 1);

    const { result, output } = await captureOutput(() => runMain([
      "--dump", dump, "--target-db", "hitrack_recovery", "--dry-run", "--allow-unverified"
    ], MONGO_URI, () => {
      throw new Error("dry run must not execute mongorestore");
    }));
    assert.equal(result, 0);
    assert.match(output, /integrity is unverified/);
    assert.match(output, /Dry run complete/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("malformed and checksum-mismatched manifests remain fatal with the override", async () => {
  const { root, dump, bson } = createDump({ withManifest: false });
  try {
    const inspected = inspectDumpPath(dump);
    fs.writeFileSync(path.join(dump, "manifest.json"), "{not-json");
    await assert.rejects(verifyManifest(inspected), /invalid JSON/);
    const malformedResult = await runMain([
      "--dump", dump, "--target-db", "hitrack_recovery", "--dry-run", "--allow-unverified"
    ], MONGO_URI, () => {
      throw new Error("malformed manifest must fail before execution");
    });
    assert.equal(malformedResult, 1);

    fs.writeFileSync(path.join(dump, "manifest.json"), JSON.stringify({ files: {} }));
    await assert.rejects(verifyManifest(inspected), /does not contain any checksums/);

    fs.writeFileSync(path.join(dump, "manifest.json"), JSON.stringify({
      files: { "hitrack_prod/matches.bson": "not-a-checksum" }
    }));
    await assert.rejects(verifyManifest(inspected), /invalid path or SHA-256/);

    fs.writeFileSync(path.join(dump, "manifest.json"), JSON.stringify({
      files: { "hitrack_prod/matches.bson": "0".repeat(64) }
    }));
    await assert.rejects(verifyManifest(inspected), /checksum does not match/);

    fs.writeFileSync(path.join(dump, "manifest.json"), JSON.stringify({
      files: { "hitrack_prod/matches.bson": crypto.createHash("sha256").update(fs.readFileSync(bson)).digest("hex") }
    }));
    assert.equal(await verifyManifest(inspected), true);

    fs.writeFileSync(path.join(dump, "hitrack_prod", "matches.metadata.json"), "{}");
    await assert.rejects(verifyManifest(inspected), /missing a checksum/);

    fs.writeFileSync(path.join(dump, "hitrack_prod", "another.bson"), "unlisted");
    await assert.rejects(verifyManifest(inspected), /missing a checksum/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("manifest traversal outside the selected dump root is rejected", async () => {
  const { root, dump } = createDump();
  const outsideFile = path.join(root, "outside.bson");
  try {
    fs.writeFileSync(outsideFile, "outside");
    const inspected = inspectDumpPath(dump);
    fs.writeFileSync(path.join(dump, "manifest.json"), JSON.stringify({
      files: { "../outside.bson": crypto.createHash("sha256").update(fs.readFileSync(outsideFile)).digest("hex") }
    }));
    await assert.rejects(verifyManifest(inspected), /invalid path/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("symlink entries escaping the selected dump root are rejected", async (t) => {
  const { root, dump } = createDump();
  const outsideDirectory = path.join(root, "outside");
  const escapeLink = path.join(dump, "hitrack_prod", "linked");
  fs.mkdirSync(outsideDirectory);
  fs.writeFileSync(path.join(outsideDirectory, "outside.bson"), "outside");
  try {
    try {
      fs.symlinkSync(outsideDirectory, escapeLink, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOSYS"].includes(error.code)) {
        t.skip(`Symlink/junction creation unavailable on ${process.platform} (${error.code}); child-link behavior not exercised.`);
        return;
      }
      throw error;
    }
    assert.throws(() => inspectDumpPath(dump), /symlink/);
    let executed = false;
    const result = await runMain([
      "--dump", dump, "--target-db", "hitrack_recovery", "--dry-run", "--allow-unverified"
    ], MONGO_URI, () => {
      executed = true;
      return { status: 0 };
    });
    assert.equal(result, 1);
    assert.equal(executed, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("symlinked dump roots are rejected", async (t) => {
  const { root, dump } = createDump();
  const symlinkRoot = path.join(root, "dump-link");
  try {
    try {
      fs.symlinkSync(dump, symlinkRoot, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOSYS"].includes(error.code)) {
        t.skip(`Symlink/junction creation unavailable on ${process.platform} (${error.code}); root-link behavior not exercised.`);
        return;
      }
      throw error;
    }
    assert.throws(() => inspectDumpPath(symlinkRoot), /symlink/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("incomplete backup directories cannot be selected for restore", () => {
  const { root, dump } = createDump();
  try {
    fs.writeFileSync(path.join(dump, ".backup-incomplete"), "incomplete");
    assert.throws(() => inspectDumpPath(dump), /incomplete backup/);
    assert.throws(() => inspectDumpPath(path.join(dump, "hitrack_prod")), /incomplete backup/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("interrupted temporary backup directories are rejected even with partial BSON output", () => {
  const { root } = createDump();
  const temporaryDump = path.join(root, ".tmp-backup-interrupted");
  try {
    fs.mkdirSync(path.join(temporaryDump, "hitrack_prod"), { recursive: true });
    fs.writeFileSync(path.join(temporaryDump, ".backup-incomplete"), "generation incomplete");
    fs.writeFileSync(path.join(temporaryDump, "hitrack_prod", "matches.bson"), "partial");
    assert.throws(() => inspectDumpPath(temporaryDump), /Temporary backup directories/);
    assert.throws(
      () => inspectDumpPath(path.join(temporaryDump, "hitrack_prod")),
      /Temporary backup directories/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("archive dumps require recognized extensions and use explicit namespace remapping", () => {
  const { root } = createDump();
  const archive = path.join(root, "backup.archive");
  try {
    fs.writeFileSync(archive, createArchiveBytes());
    const restore = buildRestoreOptions(parseArgs([
      "--dump", archive, "--target-db", "hitrack_recovery", "--confirm"
    ]), MONGO_URI);
    assert.equal(restore.dump.format, "archive");
    assert.ok(restore.restoreArgs.includes("--nsFrom=*.*"));
    assert.ok(restore.restoreArgs.includes("--nsTo=hitrack_recovery.*"));
    assert.ok(restore.restoreArgs.includes("--drop"));
    assert.throws(() => inspectDumpPath(path.join(root, "not-a-dump.txt")), /does not exist/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("archive validation rejects truncation, malformed gzip, and invalid gzip CRC", async () => {
  const { root } = createDump();
  const rawArchive = path.join(root, "valid.archive");
  const badArchive = path.join(root, "invalid.archive");
  const truncatedArchive = path.join(root, "truncated.archive");
  const oversizedHeader = path.join(root, "oversized-header.archive");
  const gzipArchive = path.join(root, "valid.archive.gz");
  const malformedGzip = path.join(root, "malformed.archive.gz");
  const badCrcGzip = path.join(root, "bad-crc.archive.gz");
  const truncatedGzip = path.join(root, "truncated.archive.gz");
  const oversizedGzip = path.join(root, "oversized.archive.gz");
  const boundaryGzip = path.join(root, "boundary.archive.gz");
  const oldSignatureArchive = path.join(root, "old-signature.archive");
  try {
    const validArchive = createArchiveBytes();
    assert.deepEqual(
      validArchive.subarray(0, 4),
      Buffer.from([0x6d, 0x2e, 0x99, 0x81])
    );
    const boundaryArchive = Buffer.concat([validArchive, Buffer.alloc(4096, 0x41)]);
    const preludeLength = 4 + validArchive.readUInt32LE(4);
    const compressed = zlib.gzipSync(validArchive);
    const boundaryCompressed = zlib.gzipSync(boundaryArchive);
    const bombCompressed = zlib.gzipSync(Buffer.concat([
      validArchive,
      Buffer.alloc(1024 * 1024, 0x41)
    ]));
    const badCrc = Buffer.from(compressed);
    badCrc[badCrc.length - 8] ^= 0xff;
    const invalidLength = Buffer.alloc(4);
    invalidLength.writeUInt32LE(0xffffffff);
    const oldSignature = Buffer.from(validArchive);
    oldSignature[1] = 0xe2;
    fs.writeFileSync(rawArchive, validArchive);
    fs.writeFileSync(oldSignatureArchive, oldSignature);
    fs.writeFileSync(badArchive, "not a MongoDB archive");
    fs.writeFileSync(truncatedArchive, validArchive.subarray(0, preludeLength));
    fs.writeFileSync(oversizedHeader, Buffer.concat([archiveSignature, invalidLength]));
    fs.writeFileSync(gzipArchive, compressed);
    fs.writeFileSync(malformedGzip, "not a gzip stream");
    fs.writeFileSync(badCrcGzip, badCrc);
    fs.writeFileSync(truncatedGzip, compressed.subarray(0, compressed.length - 4));
    fs.writeFileSync(oversizedGzip, bombCompressed);
    fs.writeFileSync(boundaryGzip, boundaryCompressed);
    assert.equal(await validateArchiveStructure(inspectDumpPath(rawArchive)), true);
    await assert.rejects(validateArchiveStructure(inspectDumpPath(oldSignatureArchive)), /signature/);
    await assert.rejects(validateArchiveStructure(inspectDumpPath(badArchive)), /signature/);
    await assert.rejects(validateArchiveStructure(inspectDumpPath(truncatedArchive)), /truncated/);
    await assert.rejects(validateArchiveStructure(inspectDumpPath(oversizedHeader)), /framing/);
    assert.equal(await validateArchiveStructure(inspectDumpPath(gzipArchive)), true);
    await assert.rejects(validateArchiveStructure(inspectDumpPath(malformedGzip)), /signature|framing/);
    await assert.rejects(validateArchiveStructure(inspectDumpPath(badCrcGzip)), /signature|framing/);
    await assert.rejects(validateArchiveStructure(inspectDumpPath(truncatedGzip)), /signature|framing/);
    assert.equal(await validateArchiveStructure(inspectDumpPath(boundaryGzip), {
      maxBytes: boundaryArchive.length
    }), true);
    await assert.rejects(validateArchiveStructure(inspectDumpPath(boundaryGzip), {
      maxBytes: boundaryArchive.length - 1
    }), /decompressed size limit/);
    await assert.rejects(validateArchiveStructure(inspectDumpPath(oversizedGzip), {
      maxBytes: 64 * 1024
    }), /decompressed size limit/);

    const previousTimeout = process.env.HITRACK_ARCHIVE_VALIDATION_TIMEOUT_MS;
    try {
      process.env.HITRACK_ARCHIVE_VALIDATION_TIMEOUT_MS = "5";
      const delayedStreamFactory = () => {
        const delayedStream = new Readable({ read() {} });
        const timer = setTimeout(() => {
          delayedStream.push(boundaryCompressed);
          delayedStream.push(null);
        }, 50);
        delayedStream.once("close", () => clearTimeout(timer));
        return delayedStream;
      };
      await assert.rejects(validateArchiveStructure(inspectDumpPath(boundaryGzip), {
        maxBytes: boundaryArchive.length,
        streamFactory: delayedStreamFactory
      }), /configured time limit/);
    } finally {
      if (previousTimeout === undefined) delete process.env.HITRACK_ARCHIVE_VALIDATION_TIMEOUT_MS;
      else process.env.HITRACK_ARCHIVE_VALIDATION_TIMEOUT_MS = previousTimeout;
    }

    const previousMaximum = process.env.HITRACK_MAX_ARCHIVE_VALIDATION_BYTES;
    try {
      process.env.HITRACK_MAX_ARCHIVE_VALIDATION_BYTES = "16";
      assert.throws(() => inspectDumpPath(boundaryGzip), /input size limit/);
      process.env.HITRACK_MAX_ARCHIVE_VALIDATION_BYTES = "0";
      assert.throws(() => inspectDumpPath(boundaryGzip), /positive whole number/);
    } finally {
      if (previousMaximum === undefined) delete process.env.HITRACK_MAX_ARCHIVE_VALIDATION_BYTES;
      else process.env.HITRACK_MAX_ARCHIVE_VALIDATION_BYTES = previousMaximum;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("archive checksum manifests are copied into the snapshot and enforced", async () => {
  const { root } = createDump();
  const archive = path.join(root, "backup.archive");
  const manifestPath = `${archive}.manifest.json`;
  try {
    const archiveBytes = createArchiveBytes();
    fs.writeFileSync(archive, archiveBytes);
    fs.writeFileSync(manifestPath, JSON.stringify({
      sha256: crypto.createHash("sha256").update(archiveBytes).digest("hex")
    }));
    const valid = await captureOutput(() => runMain([
      "--dump", archive, "--target-db", "hitrack_recovery", "--dry-run"
    ], MONGO_URI, () => {
      throw new Error("dry run must not execute mongorestore");
    }));
    assert.equal(valid.result, 0);
    assert.match(valid.output, /Dump SHA-256 manifest verified/);

    fs.writeFileSync(manifestPath, JSON.stringify({ sha256: "0".repeat(64) }));
    const invalid = await captureOutput(() => runMain([
      "--dump", archive, "--target-db", "hitrack_recovery", "--dry-run"
    ], MONGO_URI, () => {
      throw new Error("checksum mismatch must fail before execution");
    }));
    assert.equal(invalid.result, 1);
    assert.match(invalid.output, /checksum does not match/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("malformed archive dry-run refuses before invoking a restore executor", async () => {
  const { root } = createDump();
  const invalidArchive = path.join(root, "bad.archive");
  let executed = false;
  try {
    fs.writeFileSync(invalidArchive, "not a MongoDB archive");
    const { result, output } = await captureOutput(() => runMain([
      "--dump", invalidArchive, "--target-db", "hitrack_recovery", "--dry-run"
    ], MONGO_URI, () => {
      executed = true;
      return { status: 0 };
    }));
    assert.equal(result, 1);
    assert.equal(executed, false);
    assert.match(output, /archive signature or prelude framing/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("normal restore uses an injected executor with explicit destructive target arguments", async () => {
  const { root, dump, bson } = createDump();
  let invocation;
  let snapshotRoot;
  try {
    const result = await runMain([
      "--dump", dump, "--target-db", "hitrack_recovery", "--confirm"
    ], MONGO_URI, (...args) => {
      invocation = args;
      const snapshotDataDirectory = args[1][args[1].length - 1];
      snapshotRoot = path.resolve(snapshotDataDirectory, "..", "..");
      assert.equal(path.basename(snapshotRoot).startsWith("hitrack-restore-snapshot-"), true);
      assert.notEqual(path.resolve(snapshotDataDirectory), path.resolve(dump, "hitrack_prod"));
      assert.equal(fs.statSync(path.join(snapshotDataDirectory, "matches.bson")).mode & 0o222, 0);
      fs.writeFileSync(bson, "changed after snapshot");
      assert.equal(
        fs.readFileSync(path.join(snapshotDataDirectory, "matches.bson"), "utf8"),
        "dump data"
      );
      return { status: 0 };
    });
    assert.equal(result, 0);
    assert.equal(invocation[0], "mongorestore");
    assert.ok(invocation[1].includes("--drop"));
    assert.ok(invocation[1].includes("--db"));
    assert.ok(invocation[1].includes("hitrack_recovery"));
    assert.equal(invocation[2].stdio, "ignore");
    assert.equal(invocation[2].shell, false);
    assert.equal(fs.existsSync(snapshotRoot), true);
    assert.equal(fs.existsSync(path.join(snapshotRoot, ".restore-snapshot-retained")), true);
    assert.equal(fs.readFileSync(bson, "utf8"), "changed after snapshot");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restore snapshot replacement during executor cleanup is never recursively removed", async () => {
  const { root, dump } = createDump();
  let snapshotRoot;
  let replacementPath;
  let recursiveCleanupAttempted = false;
  const originalRmSync = fs.rmSync;
  try {
    fs.rmSync = (target, options) => {
      if (target === snapshotRoot) recursiveCleanupAttempted = true;
      return originalRmSync(target, options);
    };
    const result = await runMain([
      "--dump", dump, "--target-db", "hitrack_recovery", "--confirm"
    ], MONGO_URI, (...args) => {
      const dataDirectory = args[1][args[1].length - 1];
      snapshotRoot = path.resolve(dataDirectory, "..", "..");
      replacementPath = `${snapshotRoot}-replacement`;
      fs.renameSync(snapshotRoot, replacementPath);
      fs.mkdirSync(snapshotRoot);
      fs.writeFileSync(path.join(snapshotRoot, "replacement.txt"), "preserve");
      return { status: 0 };
    });
    assert.equal(result, 0);
    assert.equal(fs.readFileSync(path.join(snapshotRoot, "replacement.txt"), "utf8"), "preserve");
    assert.equal(fs.existsSync(replacementPath), true);
    assert.equal(recursiveCleanupAttempted, false);
  } finally {
    fs.rmSync = originalRmSync;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("incomplete restore snapshots are rejected until validation finishes", () => {
  const { root, dump } = createDump();
  let snapshot;
  try {
    snapshot = createRestoreSnapshot(inspectDumpPath(dump), { tempRoot: root });
    assert.throws(() => inspectDumpPath(snapshot.dumpPath), /Private restore snapshots/);
    const snapshotDump = inspectDumpPath(snapshot.dumpPath, { allowRestoreSnapshot: true });
    assert.equal(snapshotDump.format, "directory");
    finalizeRestoreSnapshot(snapshot);
    assert.equal(fs.existsSync(path.join(snapshot.directory, ".restore-snapshot-retained")), true);
    assert.throws(() => inspectDumpPath(snapshot.dumpPath), /Private restore snapshots/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("snapshot copy verification detects modified output and retains its incomplete marker", () => {
  const { root, dump } = createDump();
  const originalCopyFileSync = fs.copyFileSync;
  try {
    fs.copyFileSync = (source, destination, flags) => {
      const result = originalCopyFileSync(source, destination, flags);
      fs.writeFileSync(destination, "modified during copy");
      return result;
    };
    assert.throws(
      () => createRestoreSnapshot(inspectDumpPath(dump), { tempRoot: root }),
      /snapshot verification failed/
    );
    const snapshotRoot = fs.readdirSync(root)
      .map((entry) => path.join(root, entry))
      .find((entry) => path.basename(entry).startsWith("hitrack-restore-snapshot-"));
    assert.ok(snapshotRoot);
    assert.equal(fs.existsSync(path.join(snapshotRoot, ".restore-snapshot-incomplete")), true);
  } finally {
    fs.copyFileSync = originalCopyFileSync;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("snapshot content changes after validation fail the final integrity check", () => {
  const { root, dump } = createDump();
  let snapshot;
  try {
    snapshot = createRestoreSnapshot(inspectDumpPath(dump), { tempRoot: root });
    finalizeRestoreSnapshot(snapshot);
    const copiedBson = path.join(snapshot.dumpPath, "hitrack_prod", "matches.bson");
    fs.chmodSync(copiedBson, 0o600);
    fs.writeFileSync(copiedBson, "changed after validation");
    assert.throws(() => assertSnapshotUnchanged(snapshot), /contents changed after validation/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restore subprocess errors do not print stderr or credential-bearing URI", async () => {
  const { root, dump } = createDump();
  let snapshotRoot;
  try {
    const { result, output } = await captureOutput(() => runMain([
      "--dump", dump, "--target-db", "hitrack_recovery", "--confirm"
    ], MONGO_URI, (...args) => {
      const dataDirectory = args[1][args[1].length - 1];
      snapshotRoot = path.resolve(dataDirectory, "..", "..");
      return {
        status: 1,
        stderr: Buffer.from("mongodb://restore-user:never-log-this@localhost")
      };
    }));
    assert.equal(result, 1);
    assert.doesNotMatch(output, /restore-user|never-log-this|mongodb:\/\//);
    assert.equal(fs.existsSync(snapshotRoot), true);
    assert.equal(fs.existsSync(path.join(snapshotRoot, ".restore-snapshot-retained")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("thrown restore executor errors do not print credential-bearing details", async () => {
  const { root, dump } = createDump();
  try {
    const { result, output } = await captureOutput(() => runMain([
      "--dump", dump, "--target-db", "hitrack_recovery", "--confirm"
    ], MONGO_URI, () => {
      throw new Error("mongodb://restore-user:never-log-this@localhost");
    }));
    assert.equal(result, 1);
    assert.match(output, /Failed to run mongorestore/);
    assert.doesNotMatch(output, /restore-user|never-log-this|mongodb:\/\//);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("malformed URI validation errors do not reveal URI credentials", async () => {
  const { root, dump } = createDump();
  try {
    const { result, output } = await captureOutput(() => runMain([
      "--dump", dump, "--target-db", "hitrack_recovery", "--dry-run"
    ], "mongodb://user:must-not-log@localhost/hitrack/extra", () => {
      throw new Error("executor must not run");
    }));
    assert.equal(result, 1);
    assert.doesNotMatch(output, /user|must-not-log|mongodb:\/\//);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
