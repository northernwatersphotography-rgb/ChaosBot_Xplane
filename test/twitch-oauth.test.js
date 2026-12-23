const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");

const repository = path.resolve(__dirname, "..");
const dashboardUrl = "http://127.0.0.1:3000";
const mockTwitch = `
const EventEmitter = require("node:events");
const http = require("node:http");
const Module = require("node:module");
const originalLoad = Module._load;
let activeClient;

class MockTwitchClient extends EventEmitter {
  connect() {
	activeClient = this;
	setImmediate(() => this.emit("connected"));
	return Promise.resolve();
  }
  disconnect() {
	return Promise.resolve();
  }
  say() {}
}

Module._load = function (request, parent, isMain) {
  if (request === "./twitch-chat-client") return { Client: MockTwitchClient };
  return originalLoad.call(this, request, parent, isMain);
};

http.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
	try {
	  const command = JSON.parse(body);
	  activeClient.emit(command.event, "#testchannel", ...command.arguments);
	  response.writeHead(204).end();
	} catch (error) {
	  response.writeHead(400).end(error.message);
	}
  });
}).listen(Number(process.env.SKYKINGBOT_TEST_CONTROL_PORT), "127.0.0.1");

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
	const accessToken =
		code === "missing-scope"
		  ? "test-access-bad-scope"
		  : code === "viewer-account"
			? "test-access-viewer-account"
			: "test-access";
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
	  login: accessToken.endsWith("viewer-account") ? "viewerbot" : "testbot",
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
	  throw new Error(
		`SkykingBot exited with code ${child.exitCode}: ${child.testStderr}`,
	  );
	}
	try {
	  const status = await getStatus();
	  if (predicate(status)) return status;
	} catch (error) {
	  if (!(error.cause && error.cause.code === "ECONNREFUSED")) throw error;
	}
	await delay(100);
  }
  throw new Error(`Timed out waiting for SkykingBot status: ${child.testStderr}`);
}

async function stopBot(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await new Promise((resolve) => child.once("exit", resolve));
}

async function findAvailablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
	server.once("error", reject);
	server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => {
	server.close((error) => error ? reject(error) : resolve());
  });
  return port;
}

test("Twitch events, donations, raids, telemetry, and OAuth behave correctly", { timeout: 30000 }, async (t) => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "skykingbot-oauth-"));
  const controlPort = await findAvailablePort();
  const sourceDirectory = path.join(temporaryDirectory, "src");
  const publicDirectory = path.join(temporaryDirectory, "public");
  fs.mkdirSync(sourceDirectory);
  fs.cpSync(path.join(repository, "public"), publicDirectory, { recursive: true });
  fs.copyFileSync(path.join(repository, "src", "app.js"), path.join(sourceDirectory, "app.js"));
  fs.copyFileSync(path.join(repository, "src", "error-manager.js"), path.join(sourceDirectory, "error-manager.js"));
  fs.copyFileSync(path.join(repository, "src", "event-severity.js"), path.join(sourceDirectory, "event-severity.js"));
  fs.copyFileSync(path.join(repository, "config.example.json"), path.join(temporaryDirectory, "config.example.json"));
  const configPath = path.join(temporaryDirectory, "config.json");
  const config = JSON.parse(fs.readFileSync(path.join(temporaryDirectory, "config.example.json"), "utf8"));
  config.webhook.enable_streamlabs = true;
  config.webhook.enable_streamelements = true;
  config.webhook.streamlabs_secret = "test-webhook-secret";
  fs.writeFileSync(configPath, JSON.stringify(config));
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
	  env: {
		...process.env,
		NODE_PATH: path.join(repository, "node_modules"),
		SKYKINGBOT_TEST_CONTROL_PORT: String(controlPort),
	  },
	  stdio: ["ignore", "ignore", "pipe"],
	});
	child.testStderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
	  child.testStderr += chunk;
	});
	return waitForStatus(() => true, child);
  };

  await startBot();
  assert.equal((await getStatus()).streamlabsChatbotConnected, false);
  const setupPage = await fetch(`${dashboardUrl}/`);
  assert.equal(setupPage.status, 200);
  assert.match(await setupPage.text(), /href="https:\/\/www\.twitch\.tv\/login"/);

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

  let status;
  const invalidStateResponse = await fetch(`${dashboardUrl}/auth/twitch/callback?state=invalid&code=test-code`, { redirect: "manual" });
  assert.equal(invalidStateResponse.status, 302);
  assert.equal((await getStatus()).configured, false);

  const rejectedState = await startAuthorization();
  const rejectedCallback = await fetch(`${dashboardUrl}/auth/twitch/callback?state=${rejectedState}&code=missing-scope`, { redirect: "manual" });
  assert.equal(rejectedCallback.status, 302);
  assert.equal((await getStatus()).configured, false);

  const validState = await startAuthorization();
  const acceptedCallback = await fetch(`${dashboardUrl}/auth/twitch/callback?state=${validState}&code=viewer-account`, { redirect: "manual" });
  assert.equal(acceptedCallback.status, 302);
  status = await waitForStatus((current) => current.twitchStatus === "Connected", child);
  assert.equal(status.configured, true);
  assert.equal(status.authorizedUser, "viewerbot");
  assert.equal(status.errors.some((error) => error.code === "twitch-setup"), false);

  const activation = await fetch(`${dashboardUrl}/api/toggle`, {
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({ enabled: true }),
  });
  assert.equal(activation.status, 200);

  const streamlabsHeartbeat = await fetch(
    `${dashboardUrl}/api/integrations/streamlabs`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "heartbeat" }),
    },
  );
  assert.equal(streamlabsHeartbeat.status, 204);
  assert.equal((await getStatus()).streamlabsChatbotConnected, true);

  const initialSeverity = (await getStatus()).severity;
  const emitTwitchEvent = async (event, arguments_) => {
	const response = await fetch(`http://127.0.0.1:${controlPort}`, {
	  method: "POST",
	  headers: { "Content-Type": "application/json" },
	  body: JSON.stringify({ event, arguments: arguments_ }),
	});
	assert.equal(response.status, 204);
  };
  await emitTwitchEvent("cheer", [{ bits: "250", "display-name": "bitviewer" }]);
  await emitTwitchEvent("subscription", ["subscriber"]);
  await emitTwitchEvent("resub", ["returningviewer", 5]);
  await emitTwitchEvent("subgift", ["gifter", 1, "recipient"]);
  await emitTwitchEvent("anongift", [1, "giftrecipient"]);

  await emitTwitchEvent("raided", ["raidcaptain", 25]);
  status = await waitForStatus(
	(current) =>
	  current.events.some((event) => event.source.startsWith("Raid:")) &&
	  current.events.some((event) => event.source.startsWith("Cheer:")) &&
	  current.events.some((event) => event.source.startsWith("Subscription:")) &&
	  current.events.some((event) => event.source.startsWith("Resubscription:")) &&
	  current.events.some((event) => event.source.startsWith("Gift subscription:")) &&
	  current.events.some((event) => event.source.startsWith("Anonymous gift to")),
	child,
  );
  for (const prefix of [
	"Cheer:",
	"Subscription:",
	"Resubscription:",
	"Gift subscription:",
	"Anonymous gift to",
	"Raid:",
  ]) {
	const event = status.events.find((current) => current.source.startsWith(prefix));
	assert.ok(event, `Expected a ${prefix} event to be recorded.`);
	assert.ok(event.failureId, `Expected ${prefix} to trigger an X-Plane failure.`);
  }
  const raidEvent = status.events.find((event) => event.source.startsWith("Raid:"));
  assert.match(raidEvent.source, /raidcaptain \(25 viewers\)/);
  assert.equal(status.severity, initialSeverity + 17);

  const sendStreamlabsEvent = async (payload) =>
    fetch(`${dashboardUrl}/api/integrations/streamlabs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  const streamlabsFollow = await sendStreamlabsEvent({
    type: "follow",
    username: "newviewer",
  });
  assert.equal(streamlabsFollow.status, 200);
  const streamlabsTip = await sendStreamlabsEvent({
    type: "donation",
    username: "tipper",
    amount: 4,
    currency: "USD",
  });
  assert.equal(streamlabsTip.status, 200);
  const streamlabsHost = await sendStreamlabsEvent({
    type: "host",
    username: "hostviewer",
    viewers: 25,
  });
  assert.equal(streamlabsHost.status, 200);
  status = await getStatus();
  for (const prefix of [
    "Streamlabs follow:",
    "Streamlabs donation:",
    "Streamlabs host:",
  ]) {
    const event = status.events.find((current) => current.source.startsWith(prefix));
    assert.ok(event, `Expected a ${prefix} event to be recorded.`);
    assert.ok(event.failureId, `Expected ${prefix} to trigger an X-Plane failure.`);
  }
  assert.equal(status.severity, initialSeverity + 23);

  const invalidStreamlabsTip = await sendStreamlabsEvent({
    type: "donation",
    amount: "not-a-number",
  });
  assert.equal(invalidStreamlabsTip.status, 400);
  const unsupportedStreamlabsEvent = await sendStreamlabsEvent({
    type: "unknown-viewer-event",
  });
  assert.equal(unsupportedStreamlabsEvent.status, 400);

  const streamlabsDonation = await fetch(`${dashboardUrl}/webhook/streamlabs?token=test-webhook-secret`, {
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({ for: { amount: 4 }, from: "generousviewer", currency: "USD" }),
  });
  assert.equal(streamlabsDonation.status, 200);
  status = await waitForStatus(
	(current) => current.events.some((event) => event.source.includes("Streamlabs donation:")),
	child,
  );
  const donationEvent = status.events.find((event) => event.source.includes("Streamlabs donation:"));
  assert.match(donationEvent.source, /generousviewer \(4 USD\)/);
  assert.ok(donationEvent.failureId);
  assert.equal(status.severity, initialSeverity + 25);

  const streamElementsDonation = await fetch(`${dashboardUrl}/webhook/streamelements`, {
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({
	  type: "tip",
	  data: { amount: 6, currency: "USD", username: "tipviewer" },
	}),
  });
  assert.equal(streamElementsDonation.status, 200);
  status = await waitForStatus(
	(current) => current.events.some((event) => event.source.includes("StreamElements tip:")),
	child,
  );
  const tipEvent = status.events.find((event) => event.source.includes("StreamElements tip:"));
  assert.match(tipEvent.source, /tipviewer \(6 USD\)/);
  assert.ok(tipEvent.failureId);
  assert.equal(status.severity, initialSeverity + 28);

  const telemetry = await fetch(`${dashboardUrl}/api/xplane/telemetry`, {
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({
	  systems: { engine1: 0, engine2: 6, generator: 3, vacuum: 0 },
	}),
  });
  assert.equal(telemetry.status, 204);
  status = await getStatus();
  assert.deepEqual(
	status.systems.map(({ id, status: state }) => [id, state]),
	[
	  ["engine1", "OPERATIONAL"],
	  ["engine2", "FAILED"],
	  ["generator", "FAILURE 3"],
	  ["vacuum", "OPERATIONAL"],
	],
  );

  const invalidTelemetry = await fetch(`${dashboardUrl}/api/xplane/telemetry`, {
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({ systems: { engine1: "failed" } }),
  });
  assert.equal(invalidTelemetry.status, 400);

  const configOnDisk = JSON.parse(fs.readFileSync(configPath, "utf8"));
  configOnDisk.twitch.expires_at = Date.now() - 1;
  fs.writeFileSync(configPath, JSON.stringify(configOnDisk));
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
