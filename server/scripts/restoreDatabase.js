const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { createReadStream } = require("fs");
const { createGunzip } = require("zlib");
const { spawnSync } = require("child_process");
const { ConnectionString } = require("mongodb-connection-string-url");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env"), override: false });

const valueFlags = new Set(["--dump", "--target-db"]);
const booleanFlags = new Set([
  "--dry-run",
  "--confirm",
  "--allow-production",
  "--confirm-production",
  "--allow-unverified"
]);
const incompleteBackupMarker = ".backup-incomplete";
const incompleteRestoreSnapshotMarker = ".restore-snapshot-incomplete";
const retainedRestoreSnapshotMarker = ".restore-snapshot-retained";
const archiveSignature = Buffer.from([0x6d, 0x2e, 0x99, 0x81]);
const maximumArchiveHeaderSize = 16 * 1024 * 1024;
const restoreSnapshotPrefix = "hitrack-restore-snapshot-";
const defaultMaximumArchiveBytes = 512 * 1024 * 1024;
const maximumConfiguredArchiveBytes = 8 * 1024 * 1024 * 1024;
const defaultArchiveValidationTimeoutMs = 120000;
const maximumArchiveValidationTimeoutMs = 600000;

const readPositiveIntegerLimit = (name, defaultValue, maximumValue) => {
  const rawValue = process.env[name];
  if (rawValue === undefined) return defaultValue;
  if (!/^[1-9]\d*$/.test(rawValue)) {
    throw new Error(`${name} must be a positive whole number within its supported limit.`);
  }
  const value = Number(rawValue);
  if (!Number.isSafeInteger(value) || value > maximumValue) {
    throw new Error(`${name} must be a positive whole number within its supported limit.`);
  }
  return value;
};

const getArchiveLimits = (overrides = {}) => {
  const maxBytes = overrides.maxBytes === undefined
    ? readPositiveIntegerLimit(
      "HITRACK_MAX_ARCHIVE_VALIDATION_BYTES",
      defaultMaximumArchiveBytes,
      maximumConfiguredArchiveBytes
    )
    : overrides.maxBytes;
  const timeoutMs = overrides.timeoutMs === undefined
    ? readPositiveIntegerLimit(
      "HITRACK_ARCHIVE_VALIDATION_TIMEOUT_MS",
      defaultArchiveValidationTimeoutMs,
      maximumArchiveValidationTimeoutMs
    )
    : overrides.timeoutMs;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
    maxBytes > maximumConfiguredArchiveBytes) {
    throw new Error("Archive validation byte limit is invalid.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
    timeoutMs > maximumArchiveValidationTimeoutMs) {
    throw new Error("Archive validation time limit is invalid.");
  }
  return { maxBytes, timeoutMs };
};

const isPathWithin = (root, candidate) => {
  const relativePath = path.relative(root, candidate);
  return relativePath === "" ||
    (relativePath !== ".." && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath));
};

const isAbsoluteManifestPath = (manifestPath) => {
  return path.isAbsolute(manifestPath) ||
    path.win32.isAbsolute(manifestPath) ||
    /^[a-z]:/i.test(manifestPath);
};

const findAncestorPath = (candidate, predicate) => {
  let current = candidate;
  while (true) {
    if (predicate(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
};

const markerExists = (directory, marker) => {
  try {
    fs.lstatSync(path.join(directory, marker));
    return true;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
};

const findMarkerAncestor = (candidate, marker) => {
  return findAncestorPath(candidate, (directory) => markerExists(directory, marker));
};

const findTemporaryBackupAncestor = (candidate) => {
  return findAncestorPath(candidate, (directory) =>
    path.basename(directory).toLowerCase().startsWith(".tmp-backup-") ||
    path.basename(directory).toLowerCase().startsWith("hitrack-backup-run-")
  );
};

const findRestoreSnapshotAncestor = (candidate) => {
  return findAncestorPath(candidate, (directory) =>
    path.basename(directory).toLowerCase().startsWith(restoreSnapshotPrefix)
  );
};

const assertNotReparsePoint = (requestedPath, resolvedPath) => {
  if (process.platform !== "win32") return;
  const normalizeWindowsPath = (value) => path.win32.resolve(value)
    .replace(/[\\/]+$/, "")
    .toLowerCase();
  if (normalizeWindowsPath(requestedPath) !== normalizeWindowsPath(resolvedPath)) {
    throw new Error("Dump path contains a Windows reparse point or path alias.");
  }
};

const parseArgs = (args) => {
  const parsed = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (valueFlags.has(flag)) {
      if (parsed[flag] !== undefined || !args[index + 1] || args[index + 1].startsWith("--")) {
        throw new Error(`Missing or duplicate value for ${flag}.`);
      }
      parsed[flag] = args[index + 1];
      index += 1;
    } else if (booleanFlags.has(flag)) {
      if (parsed[flag]) throw new Error(`Duplicate flag ${flag}.`);
      parsed[flag] = true;
    } else {
      throw new Error(`Unknown argument ${flag}.`);
    }
  }
  return parsed;
};

const parseMongoUri = (mongoUri) => {
  if (typeof mongoUri !== "string" || !mongoUri) {
    throw new Error("MONGO_URI is required to identify the restore server.");
  }
  const match = mongoUri.match(/^(mongodb(?:\+srv)?:\/\/[^/?#]+)\/([^/?#]+)(?:\?[^#]*)?$/i);
  if (!match || !/^(?:[A-Za-z0-9._~!$&'()*+,;=:@-]|%[a-f0-9]{2})+$/i.test(match[2])) {
    throw new Error("MONGO_URI must contain one unambiguous, encoded database path.");
  }
  if (/%(?![a-f0-9]{2})/i.test(match[2])) {
    throw new Error("MONGO_URI contains invalid database path encoding.");
  }

  let parsed;
  try {
    parsed = new ConnectionString(mongoUri);
  } catch {
    throw new Error("MONGO_URI is not a valid MongoDB connection string.");
  }
  try {
    if (!parsed.hosts.length) throw new Error("host");
    for (const host of parsed.hosts) {
      const validatedHost = new URL(`mongodb://${host}/`);
      if (!validatedHost.hostname || host.endsWith(":")) throw new Error("host");
    }
  } catch {
    throw new Error("MONGO_URI contains an invalid MongoDB host or port.");
  }
  let configuredDatabase;
  try {
    configuredDatabase = decodeURIComponent(match[2]);
  } catch {
    throw new Error("MONGO_URI contains an invalid database path.");
  }
  if (!configuredDatabase || /[\\/\0]/.test(configuredDatabase) ||
    /[\u0000-\u001f\u007f]/.test(configuredDatabase) ||
    configuredDatabase === "." || configuredDatabase === "..") {
    throw new Error("MONGO_URI contains an invalid or ambiguous database name.");
  }
  let parsedDatabase;
  try {
    const segments = parsed.pathname.split("/");
    if (segments.length !== 2 || !segments[1]) throw new Error("invalid path");
    parsedDatabase = decodeURIComponent(segments[1]);
  } catch {
    throw new Error("MONGO_URI contains an invalid or ambiguous database path.");
  }
  if (parsedDatabase !== configuredDatabase) {
    throw new Error("MONGO_URI database path is ambiguous or was normalized.");
  }
  return { parsed, configuredDatabase };
};

const validateDatabaseName = (databaseName) => {
  if (!databaseName || databaseName.length > 63 || !/^[A-Za-z0-9_-]+$/.test(databaseName)) {
    throw new Error("Target database name must be 1-63 letters, digits, underscores, or hyphens.");
  }
};

const inspectDumpPath = (dumpPath, { allowRestoreSnapshot = false } = {}) => {
  if (!dumpPath) throw new Error("Provide a dump path with --dump <path>.");
  const requestedPath = path.resolve(dumpPath);
  if (findTemporaryBackupAncestor(requestedPath)) {
    throw new Error("Temporary backup directories cannot be used for restore.");
  }
  const requestedSnapshotRoot = findRestoreSnapshotAncestor(requestedPath);
  if (requestedSnapshotRoot && !allowRestoreSnapshot) {
    throw new Error("Private restore snapshots cannot be selected as dump input.");
  }
  if (findMarkerAncestor(requestedPath, incompleteBackupMarker)) {
    throw new Error("Dump directory is marked as an incomplete backup.");
  }
  const incompleteSnapshotRoot = findMarkerAncestor(requestedPath, incompleteRestoreSnapshotMarker);
  if (incompleteSnapshotRoot &&
    (!allowRestoreSnapshot || !path.basename(incompleteSnapshotRoot).startsWith(restoreSnapshotPrefix))) {
    throw new Error("Incomplete restore snapshots cannot be used as dump input.");
  }
  let linkStats;
  let resolvedPath;
  let stats;
  try {
    linkStats = fs.lstatSync(requestedPath);
    if (linkStats.isSymbolicLink()) throw new Error("symlink");
    resolvedPath = fs.realpathSync(requestedPath);
    assertNotReparsePoint(requestedPath, resolvedPath);
    stats = fs.statSync(resolvedPath);
  } catch {
    throw new Error("Dump path does not exist, is a symlink, or cannot be accessed.");
  }
  if (findTemporaryBackupAncestor(resolvedPath)) {
    throw new Error("Temporary backup directories cannot be used for restore.");
  }
  if (findMarkerAncestor(resolvedPath, incompleteBackupMarker)) {
    throw new Error("Dump directory is marked as an incomplete backup.");
  }
  const resolvedIncompleteSnapshotRoot =
    findMarkerAncestor(resolvedPath, incompleteRestoreSnapshotMarker);
  if (resolvedIncompleteSnapshotRoot &&
    (!allowRestoreSnapshot ||
      !path.basename(resolvedIncompleteSnapshotRoot).startsWith(restoreSnapshotPrefix))) {
    throw new Error("Incomplete restore snapshots cannot be used as dump input.");
  }

  if (stats.isFile()) {
    if (!/\.archive(?:\.gz)?$/i.test(resolvedPath)) {
      throw new Error("Dump file must be a mongodump .archive or .archive.gz file.");
    }
    if (stats.size === 0) throw new Error("Dump archive is empty.");
    if (stats.size > getArchiveLimits().maxBytes) {
      throw new Error("Dump archive exceeds the configured input size limit.");
    }
    return { resolvedPath, format: "archive", manifestPath: `${resolvedPath}.manifest.json` };
  }
  if (!stats.isDirectory()) throw new Error("Dump path must be a dump directory or archive file.");
  const rejectSymlinkEntries = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      const entryStats = fs.lstatSync(entryPath);
      if (entry.isSymbolicLink() || entryStats.isSymbolicLink()) throw new Error("symlink");
      const realEntryPath = fs.realpathSync(entryPath);
      assertNotReparsePoint(entryPath, realEntryPath);
      if (entryStats.isDirectory()) rejectSymlinkEntries(entryPath);
      else if (!entryStats.isFile()) throw new Error("unsupported entry");
    }
  };
  try {
    rejectSymlinkEntries(resolvedPath);
  } catch {
    throw new Error("Dump directory contains a symlink or cannot be inspected safely.");
  }

  const containsBson = (directory) => fs.readdirSync(directory, { withFileTypes: true })
    .some((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".bson"));
  let dataDirectory = resolvedPath;
  if (!containsBson(dataDirectory)) {
    const candidates = fs.readdirSync(resolvedPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(resolvedPath, entry.name))
      .filter(containsBson);
    if (candidates.length !== 1) {
      throw new Error("Dump directory must contain BSON files directly or one database subdirectory containing BSON files.");
    }
    dataDirectory = candidates[0];
  }
  const realDataDirectory = fs.realpathSync(dataDirectory);
  if (!isPathWithin(resolvedPath, realDataDirectory)) {
    throw new Error("Dump database directory escapes the selected dump root.");
  }
  return {
    resolvedPath,
    dataDirectory: realDataDirectory,
    format: "directory",
    manifestPath: path.join(resolvedPath, "manifest.json")
  };
};

const validateArchiveStructure = async ({ resolvedPath, format }, limitsOverride = {}) => {
  if (format !== "archive") return false;
  const { maxBytes, timeoutMs } = getArchiveLimits(limitsOverride);
  const inputStats = fs.statSync(resolvedPath);
  if (!inputStats.isFile() || inputStats.size > maxBytes) {
    throw new Error("Dump archive exceeds the configured input size limit.");
  }
  const streamFactory = limitsOverride.streamFactory || createReadStream;
  const input = streamFactory(resolvedPath);
  const decoder = resolvedPath.toLowerCase().endsWith(".gz") ? createGunzip() : null;
  const archive = decoder ? input.pipe(decoder) : input;

  await new Promise((resolve, reject) => {
    const headerParts = [];
    let headerBytes = 0;
    let expectedHeaderBytes = archiveSignature.length + 4;
    let bsonLength;
    let headerValidated = false;
    let payloadBytes = 0;
    let totalBytes = 0;
    let settled = false;
    let timer;
    const fail = (message = "Dump archive signature or prelude framing is invalid or unreadable.") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.destroy();
      if (decoder) decoder.destroy();
      reject(new Error(message));
    };
    const copyHeaderPrefix = (length) => {
      const prefix = Buffer.allocUnsafe(length);
      let offset = 0;
      for (const part of headerParts) {
        const bytesToCopy = Math.min(part.length, length - offset);
        part.copy(prefix, offset, 0, bytesToCopy);
        offset += bytesToCopy;
        if (offset === length) break;
      }
      return prefix;
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (payloadBytes === 0) {
        reject(new Error("Dump archive is truncated after its prelude."));
      } else {
        resolve();
      }
    };

    timer = setTimeout(
      () => fail("Dump archive validation exceeded the configured time limit."),
      timeoutMs
    );
    archive.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        fail("Dump archive exceeds the configured decompressed size limit.");
        return;
      }
      let offset = 0;
      while (offset < chunk.length && !headerValidated) {
        const bytesToTake = Math.min(expectedHeaderBytes - headerBytes, chunk.length - offset);
        headerParts.push(chunk.subarray(offset, offset + bytesToTake));
        headerBytes += bytesToTake;
        offset += bytesToTake;

        if (headerBytes >= archiveSignature.length &&
          !copyHeaderPrefix(archiveSignature.length).equals(archiveSignature)) {
          fail();
          return;
        }
        if (headerBytes >= archiveSignature.length + 4 && bsonLength === undefined) {
          const fixedHeader = copyHeaderPrefix(archiveSignature.length + 4);
          bsonLength = fixedHeader.readUInt32LE(archiveSignature.length);
          if (bsonLength < 5 || bsonLength > maximumArchiveHeaderSize) {
            fail();
            return;
          }
          expectedHeaderBytes = archiveSignature.length + bsonLength;
        }
        if (bsonLength !== undefined && headerBytes >= expectedHeaderBytes) {
          const bsonHeader = copyHeaderPrefix(expectedHeaderBytes);
          if (bsonHeader[expectedHeaderBytes - 1] !== 0) {
            fail();
            return;
          }
          headerParts.length = 0;
          headerValidated = true;
        }
      }
      if (headerValidated) {
        payloadBytes += chunk.length - offset;
      }
    });
    archive.on("end", finish);
    archive.on("error", () => fail());
    input.on("error", () => fail());
  });
  return true;
};

const sha256File = (filePath) => new Promise((resolve, reject) => {
  const hash = crypto.createHash("sha256");
  const stream = createReadStream(filePath);
  stream.on("error", reject);
  stream.on("data", (chunk) => hash.update(chunk));
  stream.on("end", () => resolve(hash.digest("hex")));
});

const sha256FileSync = (filePath) => {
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

const verifyManifest = async ({ resolvedPath, dataDirectory, format, manifestPath }) => {
  if (!fs.existsSync(manifestPath)) return false;
  try {
    const manifestStats = fs.lstatSync(manifestPath);
    if (manifestStats.isSymbolicLink() || !manifestStats.isFile()) {
      throw new Error("Dump manifest must be a regular file.");
    }
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw new Error("Dump manifest is invalid or cannot be accessed.");
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    throw new Error("Dump manifest is invalid JSON.");
  }

  if (format === "archive") {
    if (typeof manifest.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(manifest.sha256)) {
      throw new Error("Archive manifest must provide a SHA-256 value.");
    }
    if ((await sha256File(resolvedPath)).toLowerCase() !== manifest.sha256.toLowerCase()) {
      throw new Error("Dump archive checksum does not match its manifest.");
    }
    return true;
  }

  if (!manifest.files || typeof manifest.files !== "object" || Array.isArray(manifest.files)) {
    throw new Error("Directory manifest must provide a files map of relative paths to SHA-256 values.");
  }
  const root = path.resolve(resolvedPath);
  const realRoot = fs.realpathSync(root);
  const entries = Object.entries(manifest.files);
  if (entries.length === 0) throw new Error("Directory manifest does not contain any checksums.");
  const checksummedFiles = new Set();
  for (const [relativePath, expectedHash] of entries) {
    if (isAbsoluteManifestPath(relativePath) || relativePath.includes(":") ||
      relativePath.split(/[\\/]/).includes("..") ||
      typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/i.test(expectedHash)) {
      throw new Error("Directory manifest contains an invalid path or SHA-256 value.");
    }
    const filePath = path.resolve(root, relativePath);
    if (!isPathWithin(root, filePath) || filePath === root) {
      throw new Error("Directory manifest contains a path outside the dump directory.");
    }
    let stats;
    try {
      stats = fs.statSync(filePath);
    } catch {
      throw new Error("A file listed in the dump manifest is missing.");
    }
    let realFile;
    try {
      realFile = fs.realpathSync(filePath);
    } catch {
      throw new Error("A file listed in the dump manifest cannot be accessed.");
    }
    if (!isPathWithin(realRoot, realFile) || realFile === realRoot) {
      throw new Error("Directory manifest references a file outside the dump directory.");
    }
    if (!stats.isFile() || (await sha256File(filePath)).toLowerCase() !== expectedHash.toLowerCase()) {
      throw new Error("A dump file checksum does not match its manifest.");
    }
    checksummedFiles.add(path.resolve(filePath));
  }
  for (const entry of fs.readdirSync(dataDirectory, { withFileTypes: true })) {
    if (entry.isFile() && /\.(?:bson|metadata\.json)$/i.test(entry.name) &&
      !checksummedFiles.has(path.resolve(dataDirectory, entry.name))) {
      throw new Error("Directory manifest is missing a checksum for a dump data or metadata file.");
    }
  }
  return true;
};

const snapshotIdentity = (directory) => {
  const stats = fs.lstatSync(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error("Restore snapshot directory is invalid.");
  }
  return { dev: stats.dev, ino: stats.ino, birthtimeMs: stats.birthtimeMs };
};

const isSnapshotOwned = (directory, identity) => {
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

const copyRegularFile = (source, destination) => {
  const stats = fs.lstatSync(source);
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error("Dump snapshot source contains an unsupported filesystem entry.");
  }
  const realSource = fs.realpathSync(source);
  assertNotReparsePoint(source, realSource);
  const originalHash = sha256FileSync(source);
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  const copiedStats = fs.lstatSync(destination);
  const copiedHash = sha256FileSync(destination);
  const sourceStatsAfterCopy = fs.lstatSync(source);
  const realSourceAfterCopy = fs.realpathSync(source);
  assertNotReparsePoint(source, realSourceAfterCopy);
  const sourceHashAfterCopy = sha256FileSync(source);
  if (!copiedStats.isFile() || copiedStats.isSymbolicLink() ||
    !sourceStatsAfterCopy.isFile() || sourceStatsAfterCopy.isSymbolicLink() ||
    path.relative(realSource, realSourceAfterCopy) !== "" ||
    copiedStats.size !== stats.size || copiedHash !== originalHash ||
    sourceHashAfterCopy !== originalHash) {
    throw new Error("Dump file changed during snapshot copy or snapshot verification failed.");
  }
  fs.chmodSync(destination, 0o400);
  return copiedHash;
};

const assertSourcePathWithin = (root, source) => {
  const resolvedSource = fs.realpathSync(source);
  assertNotReparsePoint(source, resolvedSource);
  if (!isPathWithin(root, resolvedSource)) {
    throw new Error("Dump snapshot source escapes the selected dump root.");
  }
};

const copyDirectoryToSnapshot = (sourceRoot, source, destination, snapshotRoot, entries) => {
  const sourceStats = fs.lstatSync(source);
  if (!sourceStats.isDirectory() || sourceStats.isSymbolicLink()) {
    throw new Error("Dump snapshot source contains an unsupported filesystem entry.");
  }
  assertSourcePathWithin(sourceRoot, source);
  fs.mkdirSync(destination, { mode: 0o700 });
  entries.set(path.relative(snapshotRoot, destination), "directory");
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const sourcePath = path.join(source, entry.name);
    const sourceEntryStats = fs.lstatSync(sourcePath);
    if (entry.isSymbolicLink() || sourceEntryStats.isSymbolicLink()) {
      throw new Error("Dump snapshot source contains a symlink.");
    }
    assertSourcePathWithin(sourceRoot, sourcePath);
    const destinationPath = path.join(destination, entry.name);
    if (sourceEntryStats.isDirectory()) {
      copyDirectoryToSnapshot(sourceRoot, sourcePath, destinationPath, snapshotRoot, entries);
    } else if (sourceEntryStats.isFile()) {
      entries.set(
        path.relative(snapshotRoot, destinationPath),
        `file:${copyRegularFile(sourcePath, destinationPath)}`
      );
    } else {
      throw new Error("Dump snapshot source contains an unsupported filesystem entry.");
    }
  }
  fs.chmodSync(destination, 0o500);
};

const collectSnapshotEntries = (root, current = root, entries = new Map()) => {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (current === root &&
      [incompleteRestoreSnapshotMarker, retainedRestoreSnapshotMarker].includes(entry.name)) continue;
    const entryPath = path.join(current, entry.name);
    const stats = fs.lstatSync(entryPath);
    if (entry.isSymbolicLink() || stats.isSymbolicLink()) {
      throw new Error("Restore snapshot contains a symlink or reparse point.");
    }
    assertNotReparsePoint(entryPath, fs.realpathSync(entryPath));
    const relativePath = path.relative(root, entryPath);
    if (stats.isDirectory()) {
      entries.set(relativePath, "directory");
      collectSnapshotEntries(root, entryPath, entries);
    } else if (stats.isFile()) {
      entries.set(relativePath, `file:${sha256FileSync(entryPath)}`);
    } else {
      throw new Error("Restore snapshot contains an unsupported filesystem entry.");
    }
  }
  return entries;
};

const assertSnapshotUnchanged = (snapshot) => {
  if (!isSnapshotOwned(snapshot.directory, snapshot.identity)) {
    throw new Error("Restore snapshot directory changed after validation.");
  }
  const actualEntries = collectSnapshotEntries(snapshot.directory);
  if (!isSnapshotOwned(snapshot.directory, snapshot.identity)) {
    throw new Error("Restore snapshot directory changed during integrity verification.");
  }
  if (actualEntries.size !== snapshot.expectedEntries.size ||
    [...snapshot.expectedEntries].some(([name, value]) => actualEntries.get(name) !== value)) {
    throw new Error("Restore snapshot contents changed after validation.");
  }
};

const createRestoreSnapshot = (dump, { tempRoot = os.tmpdir() } = {}) => {
  const directory = fs.mkdtempSync(path.join(path.resolve(tempRoot), restoreSnapshotPrefix));
  const identity = snapshotIdentity(directory);
  const expectedEntries = new Map();
  try {
    fs.writeFileSync(
      path.join(directory, incompleteRestoreSnapshotMarker),
      "Restore snapshot creation incomplete.\n",
      { flag: "wx", mode: 0o600 }
    );
    fs.chmodSync(directory, 0o700);
    let snapshotPath;
    if (dump.format === "archive") {
      snapshotPath = path.join(directory, path.basename(dump.resolvedPath));
      expectedEntries.set(
        path.relative(directory, snapshotPath),
        `file:${copyRegularFile(dump.resolvedPath, snapshotPath)}`
      );
      let manifestStats;
      try {
        manifestStats = fs.lstatSync(dump.manifestPath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (manifestStats) {
        if (!manifestStats.isFile() || manifestStats.isSymbolicLink()) {
          throw new Error("Dump manifest must be a regular file.");
        }
        const snapshotManifest = `${snapshotPath}.manifest.json`;
        expectedEntries.set(
          path.relative(directory, snapshotManifest),
          `file:${copyRegularFile(dump.manifestPath, snapshotManifest)}`
        );
      }
    } else {
      snapshotPath = path.join(directory, "dump");
      copyDirectoryToSnapshot(dump.resolvedPath, dump.resolvedPath, snapshotPath, directory, expectedEntries);
    }
    const snapshot = { directory, identity, dumpPath: snapshotPath, expectedEntries };
    assertSnapshotUnchanged(snapshot);
    return snapshot;
  } catch (error) {
    throw new Error(`${error.message} Incomplete private restore snapshot retained at ${directory}.`);
  }
};

const finalizeRestoreSnapshot = (snapshot) => {
  assertSnapshotUnchanged(snapshot);
  fs.unlinkSync(path.join(snapshot.directory, incompleteRestoreSnapshotMarker));
  fs.writeFileSync(
    path.join(snapshot.directory, retainedRestoreSnapshotMarker),
    "Validated snapshot retained; automatic cleanup is disabled.\n",
    { flag: "wx", mode: 0o400 }
  );
  fs.chmodSync(snapshot.directory, 0o500);
};

const buildRestoreOptions = (args, mongoUri, inspectedDump) => {
  if (!args["--dump"]) throw new Error("Provide a dump path with --dump <path>.");
  if (!args["--target-db"]) throw new Error("An explicit target database is required with --target-db.");
  if (!args["--confirm"] && !args["--dry-run"]) {
    throw new Error("Restore requires explicit --confirm. Use --dry-run to validate without restoring.");
  }
  if (args["--confirm-production"] && !args["--allow-production"]) {
    throw new Error("--confirm-production requires --allow-production.");
  }

  validateDatabaseName(args["--target-db"]);
  const dump = inspectedDump || inspectDumpPath(args["--dump"]);
  const { parsed, configuredDatabase } = parseMongoUri(mongoUri);
  const productionTarget = args["--target-db"] === configuredDatabase;
  if (productionTarget && (!args["--allow-production"] || !args["--confirm-production"])) {
    throw new Error("Target matches the database in MONGO_URI. Production restores require both --allow-production and --confirm-production.");
  }
  if (args["--allow-production"] && !productionTarget) {
    throw new Error("--allow-production is only valid when the target exactly matches the database in MONGO_URI.");
  }
  if (!productionTarget && !/(?:^|[_-])(?:recovery|staging|test)(?:$|[_-])/i.test(args["--target-db"])) {
    throw new Error("Non-production restores must use a target database clearly named for recovery, staging, or testing.");
  }

  parsed.pathname = `/${encodeURIComponent(args["--target-db"])}`;
  const restoreArgs = ["--uri", parsed.toString(), "--drop"];
  if (dump.format === "archive") {
    if (dump.resolvedPath.toLowerCase().endsWith(".gz")) restoreArgs.push("--gzip");
    restoreArgs.push(`--archive=${dump.resolvedPath}`, "--nsFrom=*.*", `--nsTo=${args["--target-db"]}.*`);
  } else {
    restoreArgs.push("--db", args["--target-db"], dump.dataDirectory);
  }
  return { dump, databaseName: args["--target-db"], restoreArgs, productionTarget };
};

const main = async (
  args = process.argv.slice(2),
  mongoUri = process.env.MONGO_URI,
  execute = spawnSync,
  { tempRoot = os.tmpdir() } = {}
) => {
  let snapshot;
  try {
    const parsedArgs = parseArgs(args);
    const requestedRestore = buildRestoreOptions(parsedArgs, mongoUri);
    snapshot = createRestoreSnapshot(requestedRestore.dump, { tempRoot });
    const snapshotDump = inspectDumpPath(snapshot.dumpPath, { allowRestoreSnapshot: true });
    const restore = buildRestoreOptions(parsedArgs, mongoUri, snapshotDump);
    finalizeRestoreSnapshot(snapshot);
    const archiveValidated = await validateArchiveStructure(restore.dump);
    const manifestVerified = await verifyManifest(restore.dump);
    if (!manifestVerified && !parsedArgs["--allow-unverified"]) {
      throw new Error("Dump has no checksum manifest. Use --allow-unverified to proceed without integrity verification.");
    }
    assertSnapshotUnchanged(snapshot);
    console.log(`Validated ${restore.dump.format} dump for database "${restore.databaseName}".`);
    if (archiveValidated) {
      console.log("Archive signature and BSON prelude framing validated; full archive integrity/restorability is not established.");
    }
    if (manifestVerified) console.log("Dump SHA-256 manifest verified.");
    else console.warn("Proceeding without a manifest; dump integrity is unverified.");
    if (parsedArgs["--dry-run"]) {
      console.log("Dry run complete; mongorestore was not executed.");
      return 0;
    }
    console.warn(`DESTRUCTIVE RESTORE: mongorestore --drop will replace restored collections in "${restore.databaseName}".`);
    if (restore.productionTarget) {
      console.warn("PRODUCTION RESTORE OVERRIDE explicitly enabled.");
    }
    let result;
    try {
      result = execute("mongorestore", restore.restoreArgs, { stdio: "ignore", shell: false });
    } catch {
      console.error("Failed to run mongorestore.");
      return 1;
    }
    if (result.error) {
      console.error(result.error.code === "ENOENT"
        ? "mongorestore is not installed or not available in PATH."
        : "Failed to run mongorestore.");
      return 1;
    }
    if (result.status !== 0) {
      console.error(`mongorestore failed with exit code ${result.status}. Output is suppressed to protect credentials.`);
      return result.status || 1;
    }
    console.log(`Database restored from ${requestedRestore.dump.resolvedPath}.`);
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  } finally {
    if (snapshot) {
      try {
        const state = isSnapshotOwned(snapshot.directory, snapshot.identity)
          ? "private restore snapshot retained; automatic recursive cleanup is disabled"
          : "restore snapshot path changed; no cleanup was attempted";
        console.warn(`⚠️  ${state} at ${snapshot.directory}.`);
      } catch {
        console.error("⚠️  Restore snapshot retained; its path could not be verified for cleanup.");
      }
    }
  }
};

if (require.main === module) {
  main().then((exitCode) => {
    process.exitCode = exitCode;
  });
}

module.exports = {
  parseArgs,
  parseMongoUri,
  validateDatabaseName,
  inspectDumpPath,
  validateArchiveStructure,
  verifyManifest,
  createRestoreSnapshot,
  finalizeRestoreSnapshot,
  assertSnapshotUnchanged,
  buildRestoreOptions,
  main
};
