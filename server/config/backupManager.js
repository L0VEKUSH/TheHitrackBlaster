const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

const defaultBackupRoot = path.resolve(__dirname, "..", "backups");
const incompleteBackupMarker = ".backup-incomplete";
let backupInProgress = false;

const ensureBackupRoot = () => {
  fs.mkdirSync(defaultBackupRoot, { recursive: true });
  return defaultBackupRoot;
};

const directoryIdentity = (directory) => {
  const stats = fs.lstatSync(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error("Backup directory is not the directory created for this run.");
  }
  return { dev: stats.dev, ino: stats.ino, birthtimeMs: stats.birthtimeMs };
};

const isOwnedDirectory = (directory, identity) => {
  try {
    const stats = fs.lstatSync(directory);
    return stats.isDirectory() && !stats.isSymbolicLink() &&
      stats.dev === identity.dev && stats.ino === identity.ino &&
      stats.birthtimeMs === identity.birthtimeMs;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
};

const hashFile = (filePath) => {
  const descriptor = fs.openSync(filePath, "r");
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.alloc(64 * 1024);
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(descriptor);
  }
};

const collectBackupEntries = (root, current = root, entries = new Map()) => {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (current === root && entry.name === incompleteBackupMarker) continue;
    const entryPath = path.join(current, entry.name);
    const relativePath = path.relative(root, entryPath);
    if (entry.isSymbolicLink()) {
      throw new Error("Backup output contains an unsupported filesystem entry.");
    }
    if (entry.isDirectory()) {
      entries.set(relativePath, "directory");
      collectBackupEntries(root, entryPath, entries);
    } else if (entry.isFile()) {
      entries.set(relativePath, `file:${hashFile(entryPath)}`);
    } else {
      throw new Error("Backup output contains an unsupported filesystem entry.");
    }
  }
  return entries;
};

const verifyBackupOutput = (tempDir) => {
  const entries = collectBackupEntries(tempDir);
  if (![...entries.keys()].some((entry) => entry.toLowerCase().endsWith(".bson"))) {
    throw new Error("mongodump completed without producing BSON data files.");
  }
};

const copyDirectoryWithoutOverwrite = (sourceRoot, sourceDir, destinationDir) => {
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (sourceDir === sourceRoot && entry.name === incompleteBackupMarker) continue;
    const sourcePath = path.join(sourceDir, entry.name);
    const destinationPath = path.join(destinationDir, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(destinationPath, { mode: 0o700 });
      copyDirectoryWithoutOverwrite(sourceRoot, sourcePath, destinationPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(sourcePath, destinationPath, fs.constants.COPYFILE_EXCL);
    } else {
      throw new Error("Backup output contains an unsupported filesystem entry.");
    }
  }
};

const publishBackupWithoutOverwrite = (tempDir, finalDir) => {
  fs.mkdirSync(finalDir, { mode: 0o700 });
  const finalIdentity = directoryIdentity(finalDir);
  const markerPath = path.join(finalDir, incompleteBackupMarker);
  fs.writeFileSync(markerPath, "Backup publication incomplete.\n", { flag: "wx", mode: 0o600 });
  copyDirectoryWithoutOverwrite(tempDir, tempDir, finalDir);
  const sourceEntries = collectBackupEntries(tempDir);
  const publishedEntries = collectBackupEntries(finalDir);
  if (sourceEntries.size !== publishedEntries.size ||
    [...sourceEntries].some(([name, value]) => publishedEntries.get(name) !== value)) {
    throw new Error("Published backup does not match its temporary source.");
  }
  if (!isOwnedDirectory(finalDir, finalIdentity)) {
    throw new Error("Backup publication directory changed before it could be finalized.");
  }
  fs.unlinkSync(markerPath);
};

const runDatabaseBackup = ({ outputPath, label, tempRoot = os.tmpdir() } = {}) => {
  if (backupInProgress) {
    console.warn("⚠️  Database backup already in progress. Skipping duplicate backup.");
    return null;
  }

  const safeLabel = label === undefined ? undefined : String(label);
  if (safeLabel && !/^[A-Za-z0-9_-]+$/.test(safeLabel)) {
    console.error("❌ Backup label must contain only letters, digits, underscores, and hyphens.");
    return null;
  }

  if (!process.env.MONGO_URI) {
    console.error("❌ MONGO_URI is required to create a database backup.");
    return null;
  }

  if (!canRunBackups()) {
    console.error("❌ Local backups are unavailable because mongodump is not installed or configured.");
    return null;
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupRoot = outputPath ? path.resolve(outputPath) : ensureBackupRoot();
  const finalDir = outputPath
    ? backupRoot
    : path.join(backupRoot, safeLabel ? `backup-${safeLabel}-${timestamp}` : `backup-${timestamp}`);
  fs.mkdirSync(path.dirname(finalDir), { recursive: true, mode: 0o700 });
  if (fs.existsSync(finalDir)) {
    console.error("❌ Backup destination already exists; choose a new output path to preserve existing data.");
    return null;
  }
  backupInProgress = true;
  let tempParent;
  let tempIdentity;
  let completed = false;
  try {
    tempParent = fs.mkdtempSync(path.join(path.resolve(tempRoot), `hitrack-backup-run-${timestamp}-`));
    tempIdentity = directoryIdentity(tempParent);
    fs.writeFileSync(
      path.join(tempParent, incompleteBackupMarker),
      "Backup generation incomplete.\n",
      { flag: "wx", mode: 0o600 }
    );
    fs.chmodSync(tempParent, 0o700);
    if (!isOwnedDirectory(tempParent, tempIdentity)) {
      throw new Error("Temporary backup directory changed before mongodump started.");
    }
    let result;
    try {
      result = spawnSync("mongodump", ["--uri", process.env.MONGO_URI, "--out", tempParent], {
        stdio: "ignore",
        shell: false
      });
    } catch {
      console.error("❌ mongodump could not start.");
      return null;
    }

    if (result.error) {
      if (result.error.code === "ENOENT") {
        console.error("❌ mongodump is not installed or not available in PATH.");
      } else {
        console.error(`❌ mongodump could not start (error code ${result.error.code || "unknown"}).`);
      }
      return null;
    }

    if (result.status !== 0) {
      console.error(`❌ mongodump failed with exit code ${result.status}`);
      return null;
    }

    if (!isOwnedDirectory(tempParent, tempIdentity)) {
      throw new Error("Temporary backup directory changed during mongodump.");
    }
    verifyBackupOutput(tempParent);
    publishBackupWithoutOverwrite(tempParent, finalDir);
    completed = true;
    console.warn(`⚠️  Private backup staging data was retained at ${tempParent}; automatic recursive cleanup is disabled.`);
    console.log(`✅ Database backup completed at ${finalDir}`);
    pruneOldBackups(backupRoot);
    return finalDir;
  } finally {
    if (!completed && tempParent) {
      let state = "backup staging path could not be verified; no cleanup was attempted";
      try {
        if (isOwnedDirectory(tempParent, tempIdentity)) {
          state = "incomplete private backup staging data";
        } else {
          state = "backup staging path changed; no cleanup was attempted";
        }
      } catch {
        state = "backup staging path could not be verified; no cleanup was attempted";
      }
      console.error(`⚠️  Retained ${state} at ${tempParent}.`);
    }
    backupInProgress = false;
  }
};

const isMongodumpAvailable = () => {
  try {
    const result = spawnSync("mongodump", ["--version"], { stdio: "ignore", shell: false });
    return !result.error && result.status === 0;
  } catch (err) {
    return false;
  }
};

const canRunBackups = () => {
  return Boolean(process.env.MONGO_URI) && isMongodumpAvailable();
};

const pruneOldBackups = (backupRoot, maxBackups = Number(process.env.AUTO_BACKUP_RETENTION || 5)) => {
  try {
    const retention = Number(maxBackups);
    if (!Number.isInteger(retention) || retention < 1) {
      console.error("⚠️  Backup retention must be a positive whole number; no backups were pruned.");
      return;
    }

    const entries = fs.readdirSync(backupRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("backup-"))
      .filter((entry) => !fs.existsSync(path.join(backupRoot, entry.name, incompleteBackupMarker)))
      .map((entry) => ({
        name: entry.name,
        time: fs.statSync(path.join(backupRoot, entry.name)).mtimeMs
      }))
      .sort((a, b) => b.time - a.time);

    if (entries.length > retention) {
      console.warn("⚠️  Older backups were retained; automatic recursive pruning is disabled for filesystem race safety.");
    }
  } catch (err) {
    console.error("⚠️  Failed to prune old backups:", err.message);
  }
};

module.exports = {
  runDatabaseBackup,
  pruneOldBackups,
  ensureBackupRoot,
  defaultBackupRoot,
  isMongodumpAvailable,
  canRunBackups
};
