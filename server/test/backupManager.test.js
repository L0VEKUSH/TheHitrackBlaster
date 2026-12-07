"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");
const { test } = require("node:test");

let spawnImplementation;
const originalSpawnSync = childProcess.spawnSync;
childProcess.spawnSync = (...args) => spawnImplementation(...args);
const backupManager = require("../config/backupManager");
childProcess.spawnSync = originalSpawnSync;

const withEnvironment = async (values, callback) => {
  const previous = {};
  for (const [name, value] of Object.entries(values)) {
    previous[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    await callback();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
};

const withQuietConsole = async (callback) => {
  const originals = {
    log: console.log,
    warn: console.warn,
    error: console.error
  };
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  try {
    await callback();
  } finally {
    Object.assign(console, originals);
  }
};

const temporaryDirectory = () => fs.mkdtempSync(path.join(os.tmpdir(), "hitrack-backup-test-"));

const dumpResult = (command, args, { status = 0, error, stderr = "" } = {}) => {
  if (args[0] === "--version") return { status: 0 };
  const outputIndex = args.indexOf("--out");
  if (outputIndex !== -1 && status === 0 && !error) {
    fs.writeFileSync(path.join(args[outputIndex + 1], "collection.bson"), "test dump");
  }
  return { status, error, stderr: Buffer.from(stderr) };
};

test("S3 configuration alone never enables backups; local capability needs URI and mongodump", async () => {
  await withEnvironment({
    MONGO_URI: "mongodb://localhost/hitrack",
    AUTO_BACKUP_S3_BUCKET: "configured-bucket"
  }, async () => {
    spawnImplementation = () => ({ status: 0 });
    assert.equal(backupManager.canRunBackups(), true);

    delete process.env.MONGO_URI;
    assert.equal(backupManager.canRunBackups(), false);

    process.env.MONGO_URI = "mongodb://localhost/hitrack";
    spawnImplementation = () => ({ status: null, error: Object.assign(new Error("missing"), { code: "ENOENT" }) });
    assert.equal(backupManager.canRunBackups(), false);
  });
});

test("non-zero dump exit leaves the temporary directory marked incomplete", async () => {
  const root = temporaryDirectory();
  const loggedErrors = [];
  const originalConsoleError = console.error;
  let temporaryPath;
  try {
    await withEnvironment({ MONGO_URI: "mongodb://localhost/hitrack" }, async () => {
      spawnImplementation = (...args) => {
        if (args[1][0] === "--version") return { status: 0 };
        temporaryPath = args[1][args[1].indexOf("--out") + 1];
        assert.equal(
          fs.existsSync(path.join(temporaryPath, ".backup-incomplete")),
          true
        );
        fs.mkdirSync(path.join(temporaryPath, "hitrack"));
        fs.writeFileSync(path.join(temporaryPath, "hitrack", "partial.bson"), "partial");
        return { status: 2, stderr: Buffer.from("mongodb://user:password@host/database") };
      };
      console.error = (...args) => loggedErrors.push(args.join(" "));
      assert.equal(backupManager.runDatabaseBackup({
        outputPath: path.join(root, "manual"),
        tempRoot: root
      }), null);
    });
    assert.ok(temporaryPath);
    assert.equal(fs.existsSync(temporaryPath), true);
    assert.equal(fs.existsSync(path.join(temporaryPath, ".backup-incomplete")), true);
    assert.equal(fs.existsSync(path.join(root, "manual")), false);
    assert.ok(loggedErrors.some((line) => line.includes("exit code 2")));
    assert.equal(loggedErrors.some((line) => line.includes("password@host")), false);
  } finally {
    console.error = originalConsoleError;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mongodump spawn error leaves the temporary directory marked incomplete", async () => {
  const root = temporaryDirectory();
  let temporaryPath;
  try {
    await withEnvironment({ MONGO_URI: "mongodb://localhost/hitrack" }, async () => {
      spawnImplementation = (...args) => {
        if (args[1][0] === "--version") return { status: 0 };
        temporaryPath = args[1][args[1].indexOf("--out") + 1];
        return { status: null, error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
      };
      await withQuietConsole(async () => {
        assert.equal(backupManager.runDatabaseBackup({
          outputPath: path.join(root, "manual"),
          tempRoot: root
        }), null);
      });
    });
    assert.ok(temporaryPath);
    assert.equal(fs.existsSync(temporaryPath), true);
    assert.equal(fs.existsSync(path.join(temporaryPath, ".backup-incomplete")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("thrown mongodump errors are sanitized and retain marked staging data", async () => {
  const root = temporaryDirectory();
  const loggedErrors = [];
  const originalConsoleError = console.error;
  let temporaryPath;
  try {
    await withEnvironment({ MONGO_URI: "mongodb://localhost/hitrack" }, async () => {
      spawnImplementation = (...args) => {
        if (args[1][0] === "--version") return { status: 0 };
        temporaryPath = args[1][args[1].indexOf("--out") + 1];
        throw new Error("mongodb://user:must-not-log@host/database");
      };
      console.error = (...args) => loggedErrors.push(args.join(" "));
      assert.equal(backupManager.runDatabaseBackup({
        outputPath: path.join(root, "manual"),
        tempRoot: root
      }), null);
    });
    assert.ok(temporaryPath);
    assert.equal(fs.existsSync(temporaryPath), true);
    assert.ok(loggedErrors.some((line) => line.includes("mongodump could not start")));
    assert.equal(loggedErrors.some((line) => line.includes("must-not-log")), false);
  } finally {
    console.error = originalConsoleError;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("temporary directory creation failure is surfaced without spawning mongodump", async () => {
  const root = temporaryDirectory();
  const originalMkdtempSync = fs.mkdtempSync;
  try {
    await withEnvironment({ MONGO_URI: "mongodb://localhost/hitrack" }, async () => {
      let spawnedDump = false;
      spawnImplementation = (...args) => {
        if (args[1][0] === "--version") return { status: 0 };
        spawnedDump = true;
        return { status: 0 };
      };
      fs.mkdtempSync = () => { throw new Error("cannot create temporary directory"); };
      assert.throws(
        () => backupManager.runDatabaseBackup({ outputPath: path.join(root, "manual"), tempRoot: root }),
        /cannot create temporary directory/
      );
      assert.equal(spawnedDump, false);
    });
  } finally {
    fs.mkdtempSync = originalMkdtempSync;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("publication failure retains marked staging data and incomplete destination", async () => {
  const root = temporaryDirectory();
  const originalCopyFileSync = fs.copyFileSync;
  let temporaryPath;
  const outputPath = path.join(root, "manual");
  try {
    await withEnvironment({ MONGO_URI: "mongodb://localhost/hitrack" }, async () => {
      spawnImplementation = (...args) => {
        if (args[1][0] === "--version") return { status: 0 };
        temporaryPath = args[1][args[1].indexOf("--out") + 1];
        fs.mkdirSync(path.join(temporaryPath, "hitrack"));
        fs.writeFileSync(path.join(temporaryPath, "hitrack", "collection.bson"), "test dump");
        return { status: 0 };
      };
      fs.copyFileSync = () => { throw new Error("publication failed"); };
      assert.throws(
        () => backupManager.runDatabaseBackup({ outputPath, tempRoot: root }),
        /publication failed/
      );
    });
    assert.ok(temporaryPath);
    assert.equal(fs.existsSync(temporaryPath), true);
    assert.equal(fs.existsSync(path.join(temporaryPath, ".backup-incomplete")), true);
    assert.equal(fs.existsSync(path.join(outputPath, ".backup-incomplete")), true);
  } finally {
    fs.copyFileSync = originalCopyFileSync;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("failed backup retains its marker without attempting recursive cleanup", async () => {
  const root = temporaryDirectory();
  const originalRmSync = fs.rmSync;
  const loggedErrors = [];
  const originalConsoleError = console.error;
  let temporaryPath;
  let recursiveCleanupAttempted = false;
  try {
    await withEnvironment({ MONGO_URI: "mongodb://localhost/hitrack" }, async () => {
      spawnImplementation = (...args) => {
        if (args[1][0] === "--version") return { status: 0 };
        temporaryPath = args[1][args[1].indexOf("--out") + 1];
        return { status: 3, stderr: Buffer.from("") };
      };
      fs.rmSync = (target, options) => {
        if (target === temporaryPath) recursiveCleanupAttempted = true;
        return originalRmSync(target, options);
      };
      console.error = (...args) => loggedErrors.push(args.join(" "));
      assert.equal(backupManager.runDatabaseBackup({
        outputPath: path.join(root, "manual"),
        tempRoot: root
      }), null);
    });
    assert.ok(loggedErrors.some((line) => line.includes("mongodump failed with exit code 3")));
    assert.equal(recursiveCleanupAttempted, false);
    assert.equal(fs.existsSync(path.join(temporaryPath, ".backup-incomplete")), true);
  } finally {
    fs.rmSync = originalRmSync;
    console.error = originalConsoleError;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("replacement created during failed backup is preserved without cleanup", async () => {
  const root = temporaryDirectory();
  const loggedErrors = [];
  const originalConsoleError = console.error;
  const originalRmSync = fs.rmSync;
  let temporaryPath;
  let replacementPath;
  let recursiveCleanupAttempted = false;
  try {
    await withEnvironment({ MONGO_URI: "mongodb://localhost/hitrack" }, async () => {
      spawnImplementation = (...args) => {
        if (args[1][0] === "--version") return { status: 0 };
        temporaryPath = args[1][args[1].indexOf("--out") + 1];
        replacementPath = `${temporaryPath}-replacement`;
        fs.renameSync(temporaryPath, replacementPath);
        fs.mkdirSync(temporaryPath);
        fs.writeFileSync(path.join(temporaryPath, "owned-by-another-process.txt"), "preserve");
        return { status: 2 };
      };
      fs.rmSync = (target, options) => {
        if (target === temporaryPath) recursiveCleanupAttempted = true;
        return originalRmSync(target, options);
      };
      console.error = (...args) => loggedErrors.push(args.join(" "));
      assert.equal(backupManager.runDatabaseBackup({
        outputPath: path.join(root, "manual"),
        tempRoot: root
      }), null);
    });
    assert.equal(
      fs.readFileSync(path.join(temporaryPath, "owned-by-another-process.txt"), "utf8"),
      "preserve"
    );
    assert.equal(recursiveCleanupAttempted, false);
    assert.ok(loggedErrors.some((line) => line.includes("path changed; no cleanup was attempted")));
  } finally {
    fs.rmSync = originalRmSync;
    console.error = originalConsoleError;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("successful backup preserves its final output", async () => {
  const root = temporaryDirectory();
  const outputPath = path.join(root, "new-parent", "manual");
  try {
    await withEnvironment({ MONGO_URI: "mongodb://localhost/hitrack" }, async () => {
      spawnImplementation = dumpResult;
      await withQuietConsole(async () => {
        assert.equal(backupManager.runDatabaseBackup({ outputPath, tempRoot: root }), outputPath);
      });
    });
    assert.equal(fs.readFileSync(path.join(outputPath, "collection.bson"), "utf8"), "test dump");
    assert.equal(fs.existsSync(path.join(outputPath, ".backup-incomplete")), false);
    const retainedStage = fs.readdirSync(root)
      .map((name) => path.join(root, name))
      .find((entry) => path.basename(entry).startsWith("hitrack-backup-run-"));
    assert.ok(retainedStage);
    assert.equal(fs.existsSync(path.join(retainedStage, ".backup-incomplete")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("existing backup destinations are preserved and not overwritten", async () => {
  const root = temporaryDirectory();
  const outputPath = path.join(root, "existing");
  fs.mkdirSync(outputPath);
  fs.writeFileSync(path.join(outputPath, "keep.txt"), "preserve");
  try {
    await withEnvironment({ MONGO_URI: "mongodb://localhost/hitrack" }, async () => {
      let spawnedDump = false;
      spawnImplementation = (...args) => {
        if (args[1][0] === "--version") return { status: 0 };
        spawnedDump = true;
        return { status: 0 };
      };
      await withQuietConsole(async () => {
        assert.equal(backupManager.runDatabaseBackup({ outputPath, tempRoot: root }), null);
      });
      assert.equal(spawnedDump, false);
    });
    assert.equal(fs.readFileSync(path.join(outputPath, "keep.txt"), "utf8"), "preserve");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("backup labels cannot escape the local backup root", async () => {
  await withEnvironment({ MONGO_URI: "mongodb://localhost/hitrack" }, async () => {
    let spawnedDump = false;
    spawnImplementation = (...args) => {
      if (args[1][0] === "--version") return { status: 0 };
      spawnedDump = true;
      return { status: 0 };
    };
    await withQuietConsole(async () => {
      assert.equal(backupManager.runDatabaseBackup({ label: "../../outside" }), null);
    });
    assert.equal(spawnedDump, false);
  });
});

test("destination reservation prevents a concurrent destination collision", async () => {
  const root = temporaryDirectory();
  const outputPath = path.join(root, "raced");
  const originalMkdirSync = fs.mkdirSync;
  let temporaryPath;
  try {
    await withEnvironment({ MONGO_URI: "mongodb://localhost/hitrack" }, async () => {
      spawnImplementation = (...args) => {
        if (args[1][0] === "--version") return { status: 0 };
        temporaryPath = args[1][args[1].indexOf("--out") + 1];
        fs.mkdirSync(path.join(temporaryPath, "hitrack"));
        fs.writeFileSync(path.join(temporaryPath, "hitrack", "collection.bson"), "new dump");
        return { status: 0 };
      };
      fs.mkdirSync = (target, options) => {
        if (target === outputPath) {
          originalMkdirSync(target, options);
          fs.writeFileSync(path.join(target, "keep.txt"), "concurrent data");
        }
        return originalMkdirSync(target, options);
      };
      await assert.rejects(
        async () => backupManager.runDatabaseBackup({ outputPath, tempRoot: root }),
        { code: "EEXIST" }
      );
    });
    assert.equal(fs.readFileSync(path.join(outputPath, "keep.txt"), "utf8"), "concurrent data");
    assert.equal(fs.existsSync(temporaryPath), true);
    assert.equal(fs.existsSync(path.join(temporaryPath, ".backup-incomplete")), true);
    assert.equal(fs.existsSync(path.join(outputPath, ".backup-incomplete")), false);
  } finally {
    fs.mkdirSync = originalMkdirSync;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("retention never recursively deletes backup or unrelated directories", () => {
  const root = temporaryDirectory();
  try {
    fs.mkdirSync(path.join(root, "backup-old-1"));
    fs.mkdirSync(path.join(root, "backup-old-2"));
    fs.mkdirSync(path.join(root, "unrelated-data"));
    fs.writeFileSync(path.join(root, "unrelated-file.txt"), "keep");
    backupManager.pruneOldBackups(root, 1);
    assert.equal(fs.readdirSync(root).filter((name) => name.startsWith("backup-")).length, 2);
    assert.equal(fs.existsSync(path.join(root, "unrelated-data")), true);
    assert.equal(fs.readFileSync(path.join(root, "unrelated-file.txt"), "utf8"), "keep");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("invalid retention values do not delete any backup directories", () => {
  const root = temporaryDirectory();
  try {
    fs.mkdirSync(path.join(root, "backup-one"));
    fs.mkdirSync(path.join(root, "backup-two"));
    for (const invalidRetention of [0, -1, 1.5, "invalid"]) {
      backupManager.pruneOldBackups(root, invalidRetention);
      assert.equal(fs.existsSync(path.join(root, "backup-one")), true);
      assert.equal(fs.existsSync(path.join(root, "backup-two")), true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
