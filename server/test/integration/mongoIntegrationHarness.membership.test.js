"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { MEMBERS, REPLICA_SET, validateReplicaSetMembership } = require("../helpers/mongoIntegrationHarness");

const makeConfig = (members = MEMBERS.map((host) => ({
  host,
  priority: 1,
  arbiterOnly: false,
  hidden: false,
}))) => ({ ok: 1, config: { _id: REPLICA_SET, members } });

const makeHello = (overrides = {}) => ({
  setName: REPLICA_SET,
  hosts: [...MEMBERS],
  passives: [],
  arbiters: [],
  ...overrides,
});

test("accepts the exact approved three-member topology and MongoDB omitted empty fields", () => {
  assert.equal(validateReplicaSetMembership(makeHello(), makeConfig()), true);
  const omittedEmptyGroups = makeHello();
  delete omittedEmptyGroups.passives;
  delete omittedEmptyGroups.arbiters;
  assert.equal(validateReplicaSetMembership(omittedEmptyGroups, makeConfig()), true);
});

test("rejects an unapproved host in hello.hosts", () => {
  assert.throws(() => validateReplicaSetMembership(
    makeHello({ hosts: [...MEMBERS.slice(0, 2), "192.0.2.55:27118"] }),
    makeConfig(),
  ));
});

test("rejects an unapproved host in hello.passives", () => {
  assert.throws(() => validateReplicaSetMembership(
    makeHello({ passives: ["192.0.2.55:27118"] }),
    makeConfig(),
  ));
});

test("rejects an unapproved host in hello.arbiters", () => {
  assert.throws(() => validateReplicaSetMembership(
    makeHello({ arbiters: ["192.0.2.55:27118"] }),
    makeConfig(),
  ));
});

test("rejects an unexpected member in authoritative config", () => {
  assert.throws(() => validateReplicaSetMembership(
    makeHello(),
    makeConfig([...MEMBERS.slice(0, 2), { host: "192.0.2.55:27118", priority: 1, arbiterOnly: false, hidden: false }]),
  ));
});

test("rejects a missing authoritative config member", () => {
  assert.throws(() => validateReplicaSetMembership(makeHello(), makeConfig(MEMBERS.slice(0, 2).map((host) => ({
    host,
    priority: 1,
    arbiterOnly: false,
    hidden: false,
  })))));
});

test("rejects duplicate members in config or advertised groups", () => {
  const duplicateConfig = [
    { host: MEMBERS[0], priority: 1, arbiterOnly: false, hidden: false },
    { host: MEMBERS[0], priority: 1, arbiterOnly: false, hidden: false },
    { host: MEMBERS[2], priority: 1, arbiterOnly: false, hidden: false },
  ];
  assert.throws(() => validateReplicaSetMembership(makeHello(), makeConfig(duplicateConfig)));
  assert.throws(() => validateReplicaSetMembership(makeHello({ hosts: [MEMBERS[0], MEMBERS[0], MEMBERS[2]] }), makeConfig()));
});

test("rejects missing or malformed advertised membership data", () => {
  assert.throws(() => validateReplicaSetMembership(makeHello({ hosts: undefined }), makeConfig()));

  const passiveConfig = makeConfig(MEMBERS.map((host, index) => ({
    host,
    priority: index === 0 ? 0 : 1,
    arbiterOnly: false,
    hidden: false,
  })));
  const missingPassives = makeHello({ hosts: MEMBERS.slice(1) });
  delete missingPassives.passives;
  assert.throws(() => validateReplicaSetMembership(
    missingPassives,
    passiveConfig,
  ));
  assert.throws(() => validateReplicaSetMembership(makeHello({ arbiters: "not-an-array" }), makeConfig()));
  assert.throws(() => validateReplicaSetMembership(makeHello(), makeConfig([
    { host: 27118, priority: 1, arbiterOnly: false, hidden: false },
    ...makeConfig().config.members.slice(1),
  ])));
});

test("rejects an incorrect replica-set name in hello or authoritative config", () => {
  assert.throws(() => validateReplicaSetMembership(makeHello({ setName: "otherRS" }), makeConfig()));
  assert.throws(() => validateReplicaSetMembership(makeHello(), { ...makeConfig(), config: { ...makeConfig().config, _id: "otherRS" } }));
});
