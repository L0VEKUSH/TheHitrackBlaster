const test = require("node:test");
const assert = require("node:assert/strict");
const { sendInternalError } = require("../utils/controllerError");

test("internal controller errors return a generic response without logging error details", () => {
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(" "));

  const response = {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };

  try {
    const result = sendInternalError(response, "Load private data", {
      name: "MongoError",
      code: 123,
      message: "mongodb://private-user:private-password@example.test",
    });

    assert.equal(result, response);
    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.body, {
      success: false,
      message: "Internal server error",
    });
    assert.equal(logged.length, 1);
    assert.doesNotMatch(logged[0], /private-user|private-password|mongodb:\/\//);
    assert.match(logged[0], /Load private data failed/);
  } finally {
    console.error = originalError;
  }
});
