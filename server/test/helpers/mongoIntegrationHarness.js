"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const mongoose = require("mongoose");

const REPLICA_SET = "hitrackRS";
const MEMBERS = Object.freeze([
  "127.0.0.1:27118",
  "127.0.0.1:27119",
  "127.0.0.1:27120",
]);
const EXISTING_STAGE_ONE_DATABASE = "hitrack_it_604b12f254e044179dc880115b2f677c";

const makeDatabaseName = () => `hitrack_it_${randomUUID().replace(/-/g, "")}`;

const makeMongoUri = (databaseName) =>
  `mongodb://${MEMBERS.join(",")}/${databaseName}?replicaSet=${REPLICA_SET}`;

const validateTarget = (uri, databaseName) => {
  assert.match(databaseName, /^hitrack_it_[a-f0-9]{32}$/i, "database name must be unique and prefixed");
  assert.notEqual(databaseName, EXISTING_STAGE_ONE_DATABASE, "do not reuse the Stage 1 verification database");

  const match = /^mongodb:\/\/([^/?#]+)\/([^/?#]+)\?([^#]+)$/.exec(uri);
  assert.ok(match, "integration URI must be a plain mongodb URI with an explicit database");
  const [, authority, uriDatabaseName, query] = match;
  assert.ok(!authority.includes("@"), "integration URI must not contain credentials");
  assert.equal(uriDatabaseName, databaseName, "URI database must match this test run");

  const hosts = authority.split(",");
  assert.deepEqual([...hosts].sort(), [...MEMBERS].sort(), "URI must contain only the three verified loopback members");
  for (const host of hosts) {
    const hostMatch = /^(127\.0\.0\.1):(\d+)$/.exec(host);
    assert.ok(hostMatch, "every seed must use the IPv4 loopback address");
    assert.notEqual(Number(hostMatch[2]), 27017, "the existing MongoDB port is forbidden");
  }

  const options = new URLSearchParams(query);
  assert.equal(options.get("replicaSet"), REPLICA_SET, "URI must target the verified replica set");
  assert.equal([...options.keys()].length, 1, "unexpected URI options are not allowed");
};

const validateReplicaSetMembership = (hello, configReply) => {
  assert.ok(hello && typeof hello === "object", "hello response is required");
  assert.equal(hello.setName, REPLICA_SET, "hello must identify the verified replica set");
  assert.ok(configReply && typeof configReply === "object", "replica-set config response is required");
  assert.equal(configReply.ok, 1, "authoritative replica-set config must be readable");

  const config = configReply.config;
  assert.ok(config && typeof config === "object", "authoritative replica-set config is missing");
  assert.equal(config._id, REPLICA_SET, "authoritative config must identify the verified replica set");
  assert.ok(Array.isArray(config.members), "authoritative config members must be an array");
  assert.equal(config.members.length, MEMBERS.length, "authoritative config must contain exactly the approved members");

  const configHosts = [];
  const expectedHosts = [];
  const expectedPassives = [];
  const expectedArbiters = [];
  for (const member of config.members) {
    assert.ok(member && typeof member === "object", "each config member must be an object");
    assert.equal(typeof member.host, "string", "each config member must have a string host");
    assert.match(member.host, /^127\.0\.0\.1:(27118|27119|27120)$/, "config member host must be an approved loopback address");
    assert.equal(typeof member.priority, "number", "config member priority must be present and numeric");
    assert.ok(Number.isFinite(member.priority) && member.priority >= 0, "config member priority must be valid");
    assert.equal(typeof member.arbiterOnly, "boolean", "config member arbiterOnly flag must be present");
    assert.equal(typeof member.hidden, "boolean", "config member hidden flag must be present");
    configHosts.push(member.host);

    if (member.arbiterOnly) expectedArbiters.push(member.host);
    else if (member.priority === 0) expectedPassives.push(member.host);
    else expectedHosts.push(member.host);
  }
  assert.equal(new Set(configHosts).size, configHosts.length, "duplicate config member hosts are forbidden");
  assert.deepEqual([...configHosts].sort(), [...MEMBERS].sort(), "authoritative config hosts must exactly match approved members");
  assert.ok(!config.members.some((member) => member.hidden), "hidden members are not part of the approved topology");

  const readAdvertisedGroup = (field, expected) => {
    if (!Object.prototype.hasOwnProperty.call(hello, field)) {
      // MongoDB omits passives/arbiters when their authoritative config category is empty.
      assert.equal(expected.length, 0, `hello.${field} is missing although config requires members`);
      return [];
    }

    const values = hello[field];
    assert.ok(Array.isArray(values), `hello.${field} must be an array when present`);
    for (const value of values) {
      assert.equal(typeof value, "string", `hello.${field} entries must be strings`);
      assert.match(value, /^127\.0\.0\.1:(27118|27119|27120)$/, `hello.${field} entry must be an approved loopback address`);
    }
    assert.equal(new Set(values).size, values.length, `hello.${field} must not contain duplicates`);
    assert.deepEqual([...values].sort(), [...expected].sort(), `hello.${field} must match authoritative config membership`);
    return values;
  };

  const advertised = [
    ...readAdvertisedGroup("hosts", expectedHosts),
    ...readAdvertisedGroup("passives", expectedPassives),
    ...readAdvertisedGroup("arbiters", expectedArbiters),
  ];
  assert.equal(new Set(advertised).size, advertised.length, "advertised member groups must not overlap");
  assert.deepEqual([...advertised].sort(), [...MEMBERS].sort(), "combined advertised members must exactly match approved members");
  return true;
};

const assertConnectedTarget = async (connection, databaseName) => {
  assert.equal(connection.readyState, 1, "Mongoose connection must be ready");
  assert.equal(connection.name, databaseName, "connected database name must match this run");
  assert.equal(connection.db.databaseName, databaseName, "native connection database must match this run");
  assert.equal(connection.host, "127.0.0.1", "connected host must be loopback");
  assert.ok([27118, 27119, 27120].includes(Number(connection.port)), "connected port must be an approved member port");

  const admin = connection.db.admin();
  const hello = await admin.command({ hello: 1 });
  const config = await admin.command({ replSetGetConfig: 1 });
  validateReplicaSetMembership(hello, config);
  return { hello, config };
};

const openIntegrationRun = async () => {
  assert.equal(
    process.env.HITRACK_MONGO_INTEGRATION,
    "1",
    "explicit opt-in required; set HITRACK_MONGO_INTEGRATION=1 for the dedicated integration test",
  );

  const databaseName = makeDatabaseName();
  const uri = makeMongoUri(databaseName);
  validateTarget(uri, databaseName);

  const connection = mongoose.connection;
  assert.equal(connection.readyState, 0, "default Mongoose connection must be unused before integration setup");

  try {
    await mongoose.connect(uri, {
      serverSelectionTimeoutMS: 8000,
      connectTimeoutMS: 5000,
    });
    await assertConnectedTarget(connection, databaseName);

    const existing = await connection.db.admin().command({
      listDatabases: 1,
      nameOnly: true,
      filter: { name: databaseName },
    });
    assert.equal(existing.databases.length, 0, "generated test database must not already exist");
  } catch (error) {
    if (connection.readyState !== 0) await mongoose.disconnect().catch(() => {});
    throw error;
  }

  let writeAttempted = false;

  return {
    connection,
    databaseName,
    markWriteAttempted() {
      writeAttempted = true;
    },
    async cleanup() {
      try {
        if (!writeAttempted) return false;

        // Revalidate immediately before dropping; cleanup never follows a URI or DB name from user input.
        await assertConnectedTarget(connection, databaseName);
        const result = await connection.db.dropDatabase({
          writeConcern: { w: "majority", wtimeout: 15000 },
        });
        assert.equal(result, true, "current-run database drop must be acknowledged");
        const remaining = await connection.db.admin().command({
          listDatabases: 1,
          nameOnly: true,
          filter: { name: databaseName },
        });
        assert.equal(remaining.databases.length, 0, "current-run database must be absent after cleanup");
        return true;
      } finally {
        await mongoose.disconnect();
      }
    },
  };
};

module.exports = {
  MEMBERS,
  REPLICA_SET,
  makeDatabaseName,
  makeMongoUri,
  openIntegrationRun,
  validateReplicaSetMembership,
  validateTarget,
};
