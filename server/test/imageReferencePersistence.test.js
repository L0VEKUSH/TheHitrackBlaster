"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const Player = require("../models/Player");
const { Team, Management } = require("../models/other");
const AboutMe = require("../models/AboutMe");
const playerController = require("../controllers/playerController");
const teamController = require("../controllers/teamController");
const managementController = require("../controllers/managementController");
const aboutMeController = require("../controllers/aboutMeController");

const imageUrl = "https://api.example.test/uploads/example-123.png";

const makeResponse = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const withStub = async (model, method, replacement, run) => {
  const original = model[method];
  model[method] = replacement;
  try {
    await run();
  } finally {
    model[method] = original;
  }
};

test("player create persists the uploaded photo URL through the validated Mongoose schema", async () => {
  await withStub(Player, "create", async (data) => {
    const player = new Player(data);
    await player.validate();
    return player;
  }, async () => {
    const res = makeResponse();
    await playerController.createPlayer({ body: { name: "Test Player", role: "Batsman", photo: imageUrl } }, res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.player.photo, imageUrl);
  });
});

test("team create persists uploaded logo and flag URLs through the validated Mongoose schema", async () => {
  await withStub(Team, "create", async (data) => {
    const team = new Team(data);
    await team.validate();
    return team;
  }, async () => {
    const res = makeResponse();
    await teamController.createTeam({
      body: { name: "Test Team", logo: imageUrl, flag: imageUrl },
    }, res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.team.logo, imageUrl);
    assert.equal(res.body.team.flag, imageUrl);
  });
});

test("management create persists the uploaded image URL through the validated Mongoose schema", async () => {
  await withStub(Management, "create", async (data) => {
    const member = new Management(data);
    await member.validate();
    return member;
  }, async () => {
    const res = makeResponse();
    await managementController.createManagementMember({
      body: { name: "Test Member", role: "Coach", image: imageUrl },
    }, res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.data.image, imageUrl);
  });
});

test("About Me update persists the uploaded photo URL through the validated Mongoose schema", async () => {
  await withStub(AboutMe, "findOneAndUpdate", async (_filter, update, options) => {
    assert.equal(options.upsert, true);
    const aboutMe = new AboutMe(update);
    await aboutMe.validate();
    return aboutMe;
  }, async () => {
    const res = makeResponse();
    await aboutMeController.updateAboutMe({ body: { photo: imageUrl } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.photo, imageUrl);
  });
});
