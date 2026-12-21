const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");

const repository = path.resolve(__dirname, "..");
const dashboardUrl = "http://127.0.0.1:3000";
const mockTwitch = `
const EventEmitter = require("node:events");
const Module = require("node:module");
const originalLoad = Module._load;

class MockTwitchClient extends EventEmitter {
  connect() {
	setImmediate(() => this.emit("connected"));
	return Promise.resolve();
  }
  disconnect() {
	return Promise.resolve();
  }
  say() {}
}

Module._load = function (request, parent, isMain) {
  if (request === "tmi.js") return { Client: MockTwitchClient };
  return originalLoad.call(this, request, parent, isMain);
};

global.fetch = async (input, options = {}) => {
  const url = new URL(input);
  if (url.pathname.endsWith("/token")) {
	const parameters = new URLSearchParams(options.body);
	if (parameters.get("grant_type") === "refresh_token") {
	  return Response.json({
		access_token: "test-access-rotated",
		refresh_token: "test-refresh-rotated",
		expires_in: 3600,
	  });
	}
	const code = parameters.get("code");
	const accessToken = code === "missing-scope" ? "test-access-bad-scope" : "test-access";
	return Response.json({
	  access_token: accessToken,
	  refresh_token: "test-refresh",
	  expires_in: 3600,
	});
  }
  if (url.pathname.endsWith("/validate")) {
	const accessToken = options.headers.Authorization.slice("OAuth ".length);
	return Response.json({
	  client_id: "test-client",
	  login: "testbot",
		  scopes: accessToken.endsWith("bad-scope") ? ["chat:read"] : ["chat:read", "chat:edit"],
		});
	  }
	  throw new Error("Unexpected outbound request: " + url);
	  };
`;

async function getStatus() {
  const response = await fetch(`${dashboardUrl}/api/status`);
  assert.equal(response.status, 200);
  return response.json();
}

async function waitForStatus(predicate, child) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
	if (child.exitCode !== null) {
	  throw new Error(`SkykingBot exited with code ${child.exitCode}.`);
	}
	try {
	  const status = await getStatus();
	  if (predicate(status)) return status;
	} catch (error) {
	  if (!(error.cause && error.cause.code === "ECONNREFUSED")) throw error;
	}
	await delay(100);
  }
  throw new Error("Timed out waiting for SkykingBot status.");
}

async function stopBot(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await new Promise((resolve) => child.once("exit", resolve));
}

test("Twitch OAuth validates consent, connects, and rotates refresh tokens", { timeout: 30000 }, async (t) => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "skykingbot-oauth-"));
  const sourceDirectory = path.join(temporaryDirectory, "src");
  const publicDirectory = path.join(temporaryDirectory, "public");
  fs.mkdirSync(sourceDirectory);
  fs.cpSync(path.join(repository, "public"), publicDirectory, { recursive: true });
  fs.copyFileSync(path.join(repository, "src", "app.js"), path.join(sourceDirectory, "app.js"));
  fs.copyFileSync(path.join(repository, "src", "error-manager.js"), path.join(sourceDirectory, "error-manager.js"));
  fs.copyFileSync(path.join(repository, "config.example.json"), path.join(temporaryDirectory, "config.example.json"));
  fs.copyFileSync(path.join(temporaryDirectory, "config.example.json"), path.join(temporaryDirectory, "config.json"));
  const mockPath = path.join(temporaryDirectory, "mock-twitch.js");
  fs.writeFileSync(mockPath, mockTwitch);

  let child;
  t.after(async () => {
	await stopBot(child);
	fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  const startBot = async () => {
	child = spawn(process.execPath, ["-r", mockPath, path.join(sourceDirectory, "app.js")], {
	  cwd: temporaryDirectory,
	  env: { ...process.env, NODE_PATH: path.join(repository, "node_modules") },
	  stdio: "ignore",
	});
	return waitForStatus(() => true, child);
  };

  await startBot();
  const rejectedToggle = await fetch(`${dashboardUrl}/api/toggle`, {
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({ enabled: true }),
  });
  assert.equal(rejectedToggle.status, 409);

  const settings = await fetch(`${dashboardUrl}/api/twitch/settings`, {
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({ clientId: "test-client", clientSecret: "test-secret", channel: "testchannel" }),
  });
  assert.equal(settings.status, 200);

  const startAuthorization = async () => {
	const response = await fetch(`${dashboardUrl}/auth/twitch`, { redirect: "manual" });
	assert.equal(response.status, 302);
	const authorization = new URL(response.headers.get("location"));
	assert.equal(authorization.searchParams.get("redirect_uri"), "http://127.0.0.1:3000/auth/twitch/callback");
	assert.deepEqual(authorization.searchParams.get("scope").split(" ").sort(), ["chat:edit", "chat:read"]);
	return authorization.searchParams.get("state");
  };

  const invalidStateResponse = await fetch(`${dashboardUrl}/auth/twitch/callback?state=invalid&code=test-code`, { redirect: "manual" });
  assert.equal(invalidStateResponse.status, 302);
  assert.equal((await getStatus()).configured, false);

  const rejectedState = await startAuthorization();
  const rejectedCallback = await fetch(`${dashboardUrl}/auth/twitch/callback?state=${rejectedState}&code=missing-scope`, { redirect: "manual" });
  assert.equal(rejectedCallback.status, 302);
  assert.equal((await getStatus()).configured, false);

  const validState = await startAuthorization();
  const acceptedCallback = await fetch(`${dashboardUrl}/auth/twitch/callback?state=${validState}&code=test-code`, { redirect: "manual" });
  assert.equal(acceptedCallback.status, 302);
  let status = await waitForStatus((current) => current.twitchStatus === "Connected", child);
  assert.equal(status.configured, true);
  assert.equal(status.authorizedUser, "testbot");
  assert.equal(status.errors.some((error) => error.code === "twitch-setup"), false);

  const activation = await fetch(`${dashboardUrl}/api/toggle`, {
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({ enabled: true }),
  });
  assert.equal(activation.status, 200);

  const configPath = path.join(temporaryDirectory, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  config.twitch.expires_at = Date.now() - 1;
  fs.writeFileSync(configPath, JSON.stringify(config));
  await stopBot(child);
  child = null;

  await startBot();
  status = await waitForStatus((current) => current.twitchStatus === "Connected", child);
  assert.equal(status.configured, true);
  const rotatedConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(rotatedConfig.twitch.access_token, "test-access-rotated");
  assert.equal(rotatedConfig.twitch.refresh_token, "test-refresh-rotated");
  assert.ok(rotatedConfig.twitch.expires_at > Date.now());
});
