const assert = require("node:assert/strict");
const { test } = require("node:test");
const { severityForEvent } = require("../src/event-severity");

test("event severity scales by quantity and stays within the aircraft damage limit", () => {
  assert.equal(severityForEvent(250, 100), 3);
  assert.equal(severityForEvent(25, 10), 3);
  assert.equal(severityForEvent(25, 2), 13);
  assert.equal(severityForEvent(100000, 10), 20);
});

test("zero or invalid event quantities still register one event severity", () => {
  assert.equal(severityForEvent(0), 1);
  assert.equal(severityForEvent(Number.NaN), 1);
});

test("invalid event severity units are rejected", () => {
  assert.throws(() => severityForEvent(10, 0), /positive number/);
});
