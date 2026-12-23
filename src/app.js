const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const twitchChat = require("./twitch-chat-client");
const ErrorManager = require("./error-manager");
const { severityForEvent } = require("./event-severity");

const appDirectory = process.pkg
  ? path.dirname(process.execPath)
  : path.resolve(__dirname, "..");
const configPath = path.join(appDirectory, "config.json");
const exampleConfigPath = path.join(appDirectory, "config.example.json");
const publicDirectory = path.join(appDirectory, "public");

if (!fs.existsSync(configPath)) {
  fs.copyFileSync(exampleConfigPath, configPath);
}

const exampleConfig = JSON.parse(fs.readFileSync(exampleConfigPath, "utf8"));
let loadedConfig;
let configurationError = null;
try {
  loadedConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
  if (
    !loadedConfig ||
    Array.isArray(loadedConfig) ||
    typeof loadedConfig !== "object"
  ) {
    throw new Error("Configuration must be a JSON object.");
  }
  for (const section of ["twitch", "webhook", "behavior"]) {
    const value = loadedConfig[section];
    if (
      value !== undefined &&
      (!value || Array.isArray(value) || typeof value !== "object")
    ) {
      throw new Error(`The ${section} configuration must be an object.`);
    }
  }
} catch (error) {
  loadedConfig = exampleConfig;
  configurationError = error;
}
const config = {
  ...exampleConfig,
  ...loadedConfig,
  twitch: { ...exampleConfig.twitch, ...loadedConfig.twitch },
  webhook: { ...exampleConfig.webhook, ...loadedConfig.webhook },
  behavior: { ...exampleConfig.behavior, ...loadedConfig.behavior },
};
const legacyOAuthToken = config.twitch.oauth_token;
delete config.twitch.oauth_token;
const errorManager = new ErrorManager(path.join(appDirectory, "log.txt"), [
  legacyOAuthToken,
  config.twitch.client_secret,
  config.twitch.access_token,
  config.twitch.refresh_token,
  process.env.STREAMLABS_SECRET,
  config.webhook && config.webhook.streamlabs_secret,
]);
if (legacyOAuthToken) {
  config.twitch.access_token = "";
  config.twitch.refresh_token = "";
  config.twitch.expires_at = 0;
  try {
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  } catch (error) {
    errorManager.report(
      "legacy-token-removal",
      "Could not remove the old Twitch credential from config.json.",
      error,
    );
  }
}
if (configurationError) {
  errorManager.report(
    "config-invalid",
    "config.json is invalid. Correct the Twitch setup and save a valid configuration.",
    configurationError,
  );
}
const persistenceFile = path.resolve(
  appDirectory,
  config.behavior.persistence_file || "severity_state.json",
);
let state = { severity: 0 };
let enabled = config.behavior.enabled === true;
let twitchClient = null;
let twitchStatus = "Not authorized";
let oauthState = null;
let oauthStateExpiresAt = 0;
let tokenRefreshTimer = null;
let lastXplaneHeartbeat = 0;
let lastXplaneTelemetry = 0;
let lastStreamlabsChatbotHeartbeat = 0;
let xplaneSystems = null;
let nextEventId = 1;
let nextActionId = 1;
const events = [];
const pendingActions = [];
const pendingActionResults = new Map();

if (fs.existsSync(persistenceFile)) {
  try {
    const savedState = JSON.parse(fs.readFileSync(persistenceFile, "utf8"));
    if (Number.isFinite(savedState.severity)) {
      state.severity = Math.max(0, savedState.severity);
    }
  } catch (error) {
    errorManager.report(
      "severity-state-read",
      "Could not read saved failure severity.",
      error,
    );
  }
}

function saveState() {
  try {
    fs.writeFileSync(persistenceFile, `${JSON.stringify(state, null, 2)}\n`);
    errorManager.resolve("severity-state-save");
    errorManager.resolve("severity-state-read");
    return true;
  } catch (error) {
    errorManager.report(
      "severity-state-save",
      "Could not save failure severity.",
      error,
    );
    return false;
  }
}

function recordEvent(source, detail, failureId = "") {
  events.unshift({
    id: nextEventId++,
    timestamp: new Date().toISOString(),
    source: String(source).replace(/[|\r\n]/g, " "),
    detail: String(detail).replace(/[|\r\n]/g, " "),
    failureId,
    severity: state.severity,
  });

  if (events.length > 50) events.pop();
}

const logger = {
  log: (...args) => {
    if (config.behavior.debug_mode) console.log(...args);
  },
  warn: (...args) => console.warn(...args),
};

const FAILURE_TIERS = {
  mild: [
    { id: "vacuum_failure", description: "Vacuum-driven instruments fail." },
    { id: "generator_failure", description: "The electrical generator fails." },
  ],
  moderate: [
    { id: "generator_failure", description: "The electrical generator fails." },
    { id: "engine1_failure", description: "Engine 1 fails." },
  ],
  severe: [
    { id: "engine1_failure", description: "Engine 1 fails." },
    { id: "engine2_failure", description: "Engine 2 fails." },
    {
      id: "electrical_failure",
      description: "The generator and vacuum-driven instruments fail.",
    },
  ],
};

const XPLANE_SYSTEMS = [
  { id: "engine1", label: "ENGINE 1" },
  { id: "engine2", label: "ENGINE 2" },
  { id: "generator", label: "GENERATOR" },
  { id: "vacuum", label: "VACUUM / INSTRUMENTS" },
];

function chooseFailure(currentSeverity) {
  let tier = FAILURE_TIERS.severe;
  if (currentSeverity <= 3) {
    tier = FAILURE_TIERS.mild;
  } else if (currentSeverity <= 6) {
    tier = FAILURE_TIERS.moderate;
  }
  return tier[Math.floor(Math.random() * tier.length)];
}

function applyFailure(source, amount, allowWhenDisabled = false) {
  if (!enabled && !allowWhenDisabled) {
    recordEvent(source, "Ignored while the bot is off.");
    return false;
  }

  if (amount === 0) {
    recordEvent(source, "No severity change requested.");
    return false;
  }
  if (amount < 0 && state.severity === 0) {
    recordEvent(source, "Nothing to repair; severity is already zero.");
    return false;
  }

  const previousSeverity = state.severity;
  state.severity = Math.max(0, state.severity + amount);
  saveState();

  const isRepair = amount < 0;
  const repairAmount = previousSeverity - state.severity;
  const failure = isRepair ? null : chooseFailure(state.severity);
  const payload = {
    id: nextActionId++,
    cmd: isRepair ? "repair" : "fail",
    source,
    severity: state.severity,
    ...(failure && {
      failure_id: failure.id,
      description: failure.description,
    }),
    ...(isRepair && {
      repair_amount: repairAmount,
      description: "Repair applied.",
    }),
    timestamp: new Date().toISOString(),
  };

  pendingActions.push(payload);
  if (pendingActions.length > 100) {
    pendingActions.shift();
    errorManager.report(
      "xplane-action-queue-overflow",
      "The X-Plane panel is not processing actions. Older queued actions were dropped.",
    );
  }
  recordEvent(
    source,
    isRepair ? "Repair applied." : failure.description,
    failure?.id || "",
  );
  logger.log("[SkykingBot] Queued X-Plane action:", payload);
  return true;
}

const twitchRedirectUri = "http://127.0.0.1:3000/auth/twitch/callback";
const requiredTwitchScopes = ["chat:read", "chat:edit"];
let tokenRefreshInProgress = null;

async function twitchTokenRequest(parameters) {
  const response = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(parameters),
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json();
  if (!response.ok) {
    throw new Error(
      `Twitch token request failed (${response.status}): ${result.message || "request rejected"}`,
    );
  }
  return result;
}

async function validateTwitchToken(accessToken) {
  const response = await fetch("https://id.twitch.tv/oauth2/validate", {
    headers: { Authorization: `OAuth ${accessToken}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`Twitch token validation failed (${response.status}).`);
  }
  const validation = await response.json();
  if (
    validation.client_id !== config.twitch.client_id ||
    typeof validation.login !== "string" ||
    !Array.isArray(validation.scopes)
  ) {
    throw new Error("The Twitch token does not match the configured application.");
  }
  const missingScopes = requiredTwitchScopes.filter(
    (scope) => !validation.scopes.includes(scope),
  );
  if (missingScopes.length > 0) {
    throw new Error(
      `Twitch authorization is missing required permissions: ${missingScopes.join(", ")}. Reconnect and approve them.`,
    );
  }
  return validation;
}

function persistConfig() {
  const temporaryPath = `${configPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(config, null, 2)}\n`);
    fs.renameSync(temporaryPath, configPath);
  } catch (error) {
    if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
    throw error;
  }
}

function scheduleTwitchTokenRefresh() {
  if (tokenRefreshTimer) clearTimeout(tokenRefreshTimer);
  if (!config.twitch.refresh_token || !config.twitch.expires_at) return;

  const delay = Math.max(
    1000,
    config.twitch.expires_at - Date.now() - 5 * 60 * 1000,
  );
  tokenRefreshTimer = setTimeout(() => {
    renewTwitchToken().catch((error) => {
      twitchStatus = "Authorization required";
      errorManager.report(
        "twitch-token-renewal",
        "Twitch could not renew the access token. Reconnect your Twitch account.",
        error,
      );
    });
  }, delay);
  tokenRefreshTimer.unref();
}

async function renewTwitchToken() {
  if (tokenRefreshInProgress) return tokenRefreshInProgress;
  if (!config.twitch.client_id || !config.twitch.client_secret || !config.twitch.refresh_token) {
    throw new Error("Twitch app credentials or refresh token are missing.");
  }

  tokenRefreshInProgress = (async () => {
    const result = await twitchTokenRequest({
      grant_type: "refresh_token",
      refresh_token: config.twitch.refresh_token,
      client_id: config.twitch.client_id,
      client_secret: config.twitch.client_secret,
    });
    await storeTwitchTokens(result);
    errorManager.resolve("twitch-token-renewal");
    errorManager.resolve("twitch-authorization");
    connectTwitch();
  })();

  try {
    await tokenRefreshInProgress;
  } finally {
    tokenRefreshInProgress = null;
  }
}

async function storeTwitchTokens(tokens) {
  if (
    typeof tokens.access_token !== "string" ||
    typeof tokens.refresh_token !== "string" ||
    !Number.isFinite(tokens.expires_in) ||
    tokens.expires_in <= 0
  ) {
    throw new Error("Twitch returned incomplete token renewal details.");
  }

  const validation = await validateTwitchToken(tokens.access_token);
  const previousTokens = {
    username: config.twitch.username,
    access_token: config.twitch.access_token,
    refresh_token: config.twitch.refresh_token,
    expires_at: config.twitch.expires_at,
  };
  config.twitch.username = validation.login;
  config.twitch.access_token = tokens.access_token;
  config.twitch.refresh_token = tokens.refresh_token;
  config.twitch.expires_at = Date.now() + tokens.expires_in * 1000;
  try {
    persistConfig();
  } catch (error) {
    Object.assign(config.twitch, previousTokens);
    throw error;
  }
  errorManager.addSecret(tokens.access_token);
  errorManager.addSecret(tokens.refresh_token);
  scheduleTwitchTokenRefresh();
}

async function initializeTwitchAuthorization() {
  if (!config.twitch.access_token || !config.twitch.refresh_token) {
    twitchStatus = "Authorization required";
    return;
  }

  try {
    await validateTwitchToken(config.twitch.access_token);
    if (config.twitch.expires_at <= Date.now() + 5 * 60 * 1000) {
      await renewTwitchToken();
    } else {
      scheduleTwitchTokenRefresh();
      connectTwitch();
    }
  } catch (validationError) {
    try {
      await renewTwitchToken();
    } catch (refreshError) {
      twitchStatus = "Authorization required";
      errorManager.report(
        "twitch-authorization",
        "Twitch authorization expired or was revoked. Reconnect your Twitch account.",
        refreshError || validationError,
      );
    }
  }
}

function isModeratorOrBroadcaster(userstate) {
  return (
    userstate.mod || Boolean(userstate.badges && userstate.badges.broadcaster)
  );
}

function connectTwitch() {
  if (twitchClient) {
    twitchClient.disconnect().catch((error) => {
      logger.warn("[Twitch] Error disconnecting:", error.message);
    });
    twitchClient = null;
  }

  const token = config.twitch.access_token;
  if (!token || !config.twitch.username || !config.twitch.channel) {
    twitchStatus = "Authorization required";
    return;
  }

  twitchStatus = "Connecting";
  const client = new twitchChat.Client({
    identity: {
      username: config.twitch.username,
      password: token.startsWith("oauth:") ? token : `oauth:${token}`,
    },
    channels: [`#${config.twitch.channel}`],
  });
  twitchClient = client;

  client.on("connected", () => {
    twitchStatus = "Connected";
    errorManager.resolve("twitch-connection");
    recordEvent("Twitch", "Connected to the channel.");
  });
  client.on("disconnected", (reason) => {
    if (twitchClient !== client) return;
    twitchStatus = "Disconnected";
    const detail = `Twitch disconnected: ${reason || "connection closed"}`;
    errorManager.report("twitch-connection", detail);
    recordEvent("Twitch", detail);
  });
  client.on("cheer", (channel, userstate) => {
    const bits = Number.parseInt(userstate.bits || "0", 10);
    const configuredBitUnit = Number(config.behavior.bits_per_severity);
    const perSeverity =
      Number.isFinite(configuredBitUnit) && configuredBitUnit > 0
        ? configuredBitUnit
        : 100;
    applyFailure(
      `Cheer: ${userstate["display-name"] || "viewer"} (${bits} bits)`,
      severityForEvent(bits, perSeverity),
    );
  });
  client.on("subscription", (channel, username) => {
    applyFailure(`Subscription: ${username}`, 3);
    logger.log(`[Twitch] ${username} subscribed.`);
  });
  client.on("resub", (channel, username, months) => {
    applyFailure(`Resubscription: ${username}`, 2);
    logger.log(`[Twitch] ${username} resubscribed for ${months} months.`);
  });
  client.on("subgift", (channel, username, streakMonths, recipient) => {
    applyFailure(`Gift subscription: ${username} to ${recipient}`, 3);
    logger.log(`[Twitch] ${username} gifted a subscription to ${recipient}.`);
  });
  client.on("anongift", (channel, streakMonths, recipient) => {
    applyFailure(`Anonymous gift to ${recipient}`, 3);
    logger.log(
      `[Twitch] An anonymous viewer gifted a subscription to ${recipient}.`,
    );
  });
  client.on("submysterygift", (channel, username, giftCount) => {
    applyFailure(
      `Community gifts: ${username} (${giftCount} subscriptions)`,
      severityForEvent(giftCount),
    );
  });
  client.on("raided", (channel, username, viewers) => {
    const parsedViewers = Number.parseInt(viewers, 10);
    const raidViewers = Number.isFinite(parsedViewers)
      ? Math.max(0, parsedViewers)
      : 0;
    applyFailure(
      `Raid: ${username} (${raidViewers} viewers)`,
      severityForEvent(raidViewers, 10),
    );
  });
  client.on("message", (channel, userstate, message, self) => {
    if (self) return;

    const command = message.trim();
    if (command === "!status") {
      client.say(channel, `Current failure severity: ${state.severity}.`);
      return;
    }
    if (!command.startsWith("!repair")) return;
    if (!isModeratorOrBroadcaster(userstate)) {
      client.say(
        channel,
        "Only moderators or the broadcaster can repair failures.",
      );
      return;
    }

    const parts = command.split(/\s+/);
    let amount = -Math.min(2, state.severity);
    if (parts.length > 1) {
      if (parts[1].toLowerCase() === "full") {
        amount = -state.severity;
      } else {
        const requestedAmount = Number.parseInt(parts[1], 10);
        if (Number.isFinite(requestedAmount))
          amount = -Math.abs(requestedAmount);
      }
    }

    applyFailure("Twitch repair", amount, true);
    client.say(channel, `Repair applied. New severity: ${state.severity}.`);
  });

  client.connect().catch((error) => {
    if (twitchClient !== client) return;
    twitchStatus = "Connection failed";
    errorManager.report("twitch-connection", "Could not connect to Twitch.", error);
    recordEvent("Twitch", "Connection failed. See log.txt for details.");
  });
}

const app = express();
app.use(express.json({ limit: "32kb" }));
app.use((request, response, next) => {
  response.on("finish", () => {
    if (response.statusCode < 400) {
      errorManager.resolve(`request:${request.path}`);
    }
  });
  next();
});
app.use(express.static(publicDirectory));

function hasTwitchAuthorization() {
  return Boolean(
    typeof config.twitch.username === "string" &&
      config.twitch.username &&
      config.twitch.channel &&
      config.twitch.access_token &&
      config.twitch.refresh_token &&
      config.twitch.expires_at > Date.now(),
  );
}

function getStatus() {
  const telemetryFresh = Date.now() - lastXplaneTelemetry < 6000;
  return {
    enabled,
    configured: hasTwitchAuthorization(),
    oauthConfigured: Boolean(
      config.twitch.client_id && config.twitch.client_secret,
    ),
    channel: config.twitch.channel || "",
    authorizedUser: config.twitch.username || "",
    tokenExpiresAt: config.twitch.expires_at || 0,
    twitchStatus,
    xplaneConnected: Date.now() - lastXplaneHeartbeat < 6000,
    panelConnected: Date.now() - lastXplaneHeartbeat < 6000,
    streamlabsChatbotConnected:
      Date.now() - lastStreamlabsChatbotHeartbeat < 45000,
    systems: XPLANE_SYSTEMS.map((system) => {
      const value = telemetryFresh && xplaneSystems
        ? xplaneSystems[system.id]
        : null;
      return {
        id: system.id,
        label: system.label,
        value,
        status:
          value === null
            ? "NO DATA"
            : value === 6
              ? "FAILED"
              : value === 0
                ? "OPERATIONAL"
                : `FAILURE ${value}`,
      };
    }),
    severity: state.severity,
    events,
    errors: errorManager.list(),
  };
}

app.get("/api/status", (request, response) => {
  response.json(getStatus());
});

app.get("/auth/twitch", (request, response) => {
  if (!config.twitch.client_id || !config.twitch.client_secret) {
    response.redirect("/?twitch=app_setup_required");
    return;
  }

  oauthState = crypto.randomBytes(32).toString("hex");
  oauthStateExpiresAt = Date.now() + 10 * 60 * 1000;
  const authorizeUrl = new URL("https://id.twitch.tv/oauth2/authorize");
  authorizeUrl.search = new URLSearchParams({
    client_id: config.twitch.client_id,
    redirect_uri: twitchRedirectUri,
    response_type: "code",
    scope: requiredTwitchScopes.join(" "),
    state: oauthState,
  }).toString();
  response.redirect(authorizeUrl.toString());
});

app.get("/auth/twitch/callback", async (request, response) => {
  const suppliedState = request.query.state;
  const expectedState = oauthState;
  oauthState = null;
  if (
    typeof suppliedState !== "string" ||
    !expectedState ||
    Date.now() > oauthStateExpiresAt ||
    suppliedState.length !== expectedState.length ||
    !crypto.timingSafeEqual(
      Buffer.from(suppliedState),
      Buffer.from(expectedState),
    )
  ) {
    errorManager.report(
      "twitch-authorization",
      "Twitch authorization could not be verified. Start the connect process again.",
    );
    response.redirect("/?twitch=authorization_failed");
    return;
  }

  if (request.query.error || typeof request.query.code !== "string") {
    errorManager.report(
      "twitch-authorization",
      "Twitch authorization was cancelled or denied. Approve the requested permissions to connect.",
    );
    response.redirect("/?twitch=authorization_denied");
    return;
  }

  try {
    const tokens = await twitchTokenRequest({
      client_id: config.twitch.client_id,
      client_secret: config.twitch.client_secret,
      code: request.query.code,
      grant_type: "authorization_code",
      redirect_uri: twitchRedirectUri,
    });
    await storeTwitchTokens(tokens);
    errorManager.resolve("twitch-authorization");
    errorManager.resolve("twitch-token-renewal");
    errorManager.resolve("twitch-setup");
    connectTwitch();
    response.redirect("/?twitch=connected");
  } catch (error) {
    errorManager.report(
      "twitch-authorization",
      "Could not complete Twitch authorization. Check the app credentials and callback URL, then try again.",
      error,
    );
    response.redirect("/?twitch=authorization_failed");
  }
});

app.get("/xplane/status", (request, response) => {
  lastXplaneHeartbeat = Date.now();
  errorManager.resolve("xplane-panel-connection");
  const status = getStatus();
  const lines = [
    `enabled=${status.enabled}`,
    `severity=${status.severity}`,
    `twitch=${status.twitchStatus}`,
    `xplane=${status.xplaneConnected ? "Connected" : "Disconnected"}`,
    `panel=${status.panelConnected ? "Connected" : "Disconnected"}`,
  ];
  for (const event of status.events.slice(0, 8)) {
    lines.push(
      `event=${event.timestamp}|${event.source}|${event.severity}|${event.detail}`,
    );
  }
  for (const error of status.errors) {
    lines.push(`error=${error.code}|${error.message}`);
  }
  for (const action of pendingActions.splice(0)) {
    pendingActionResults.set(action.id, action);
    const safeSource = action.source.replace(/[;|\r\n]/g, " ");
    lines.push(
      `action=${action.id};${action.cmd};${action.failure_id || ""};${action.repair_amount || 0};${safeSource}`,
    );
  }
  response.type("text/plain").send(lines.join("\n"));
});

app.post("/api/xplane/telemetry", (request, response) => {
  const systems = request.body && request.body.systems;
  const validSystems =
    systems &&
    typeof systems === "object" &&
    !Array.isArray(systems) &&
    XPLANE_SYSTEMS.every((system) =>
      Number.isFinite(systems[system.id]),
    );
  if (!validSystems) {
    response.status(400).json({
      error: "Telemetry must include numeric engine, generator, and vacuum system readings.",
    });
    return;
  }

  xplaneSystems = Object.fromEntries(
    XPLANE_SYSTEMS.map((system) => [system.id, systems[system.id]]),
  );
  lastXplaneTelemetry = Date.now();
  response.sendStatus(204);
});

app.post("/api/integrations/streamlabs", (request, response) => {
  const payload = request.body;
  if (!payload || typeof payload.type !== "string") {
    response.status(400).json({ error: "A Streamlabs event type is required." });
    return;
  }

  if (payload.type === "heartbeat") {
    lastStreamlabsChatbotHeartbeat = Date.now();
    response.sendStatus(204);
    return;
  }

  const username =
    typeof payload.username === "string" && payload.username.trim()
      ? payload.username.trim().slice(0, 100)
      : "viewer";
  switch (payload.type) {
    case "follow":
      applyFailure(`Streamlabs follow: ${username}`, 1);
      break;
    case "donation": {
      const amount = Number(payload.amount);
      if (!Number.isFinite(amount) || amount < 0) {
        response.status(400).json({
          error: "A Streamlabs donation must have a non-negative amount.",
        });
        return;
      }
      const currency =
        typeof payload.currency === "string" && payload.currency.trim()
          ? payload.currency.trim().slice(0, 12)
          : "USD";
      applyFailure(
        `Streamlabs donation: ${username} (${amount} ${currency})`,
        severityForEvent(amount, 2),
      );
      break;
    }
    case "host": {
      const viewers = Number(payload.viewers || 0);
      if (!Number.isInteger(viewers) || viewers < 0) {
        response.status(400).json({
          error: "A Streamlabs host must have a non-negative whole viewer count.",
        });
        return;
      }
      applyFailure(
        `Streamlabs host: ${username} (${viewers} viewers)`,
        severityForEvent(viewers, 10),
      );
      break;
    }
    default:
      response.status(400).json({
        error: "Unsupported Streamlabs event type.",
      });
      return;
  }

  response.json(getStatus());
});

app.post("/api/toggle", (request, response) => {
  if (typeof request.body.enabled !== "boolean") {
    const message = "The enabled value must be true or false.";
    errorManager.report("invalid-toggle", message);
    response.status(400).json({ error: message });
    return;
  }

  const isConfigured = hasTwitchAuthorization();
  if (request.body.enabled && !isConfigured) {
    const message = "Complete Twitch setup before activating SkykingBot.";
    errorManager.report("twitch-setup", message);
    response.status(409).json({ error: message });
    return;
  }

  errorManager.resolve("invalid-toggle");
  if (!request.body.enabled) errorManager.resolve("twitch-setup");
  const previousEnabled = enabled;
  enabled = request.body.enabled;
  config.behavior.enabled = enabled;
  try {
    persistConfig();
  } catch (error) {
    enabled = previousEnabled;
    config.behavior.enabled = previousEnabled;
    errorManager.report(
      "config-save",
      "Could not save SkykingBot settings.",
      error,
    );
    response.status(500).json({ error: "Could not save settings. See log.txt." });
    return;
  }
  errorManager.resolve("config-save");
  recordEvent("Bot", enabled ? "Bot activated." : "Bot deactivated.");
  response.json(getStatus());
});

app.post("/api/twitch/settings", (request, response) => {
  const { clientId, clientSecret, channel } = request.body;
  if (
    typeof clientId !== "string" ||
    typeof clientSecret !== "string" ||
    typeof channel !== "string" ||
    !clientId.trim() ||
    !clientSecret.trim() ||
    !channel.trim()
  ) {
    response.status(400).json({
      error: "Enter your Twitch application's client ID, client secret, and channel.",
    });
    return;
  }

  const previousSettings = { ...config.twitch };
  const previousEnabled = enabled;
  config.twitch.client_id = clientId.trim();
  config.twitch.client_secret = clientSecret.trim();
  config.twitch.channel = channel.trim().replace(/^#/, "");
  config.twitch.username = "";
  config.twitch.access_token = "";
  config.twitch.refresh_token = "";
  config.twitch.expires_at = 0;
  enabled = false;
  config.behavior.enabled = false;
  try {
    persistConfig();
  } catch (error) {
    Object.assign(config.twitch, previousSettings);
    enabled = previousEnabled;
    config.behavior.enabled = previousEnabled;
    errorManager.report(
      "twitch-settings-save",
      "Could not save Twitch application settings.",
      error,
    );
    response.status(500).json({ error: "Could not save settings. See log.txt." });
    return;
  }

  errorManager.addSecret(config.twitch.client_secret);
  if (twitchClient) {
    twitchClient.disconnect().catch((error) => {
      logger.warn("[Twitch] Error disconnecting:", error.message);
    });
    twitchClient = null;
  }
  if (tokenRefreshTimer) clearTimeout(tokenRefreshTimer);
  twitchStatus = "Authorization required";
  errorManager.resolve("twitch-authorization");
  errorManager.resolve("twitch-token-renewal");
  errorManager.resolve("twitch-connection");
  errorManager.resolve("twitch-settings-save");
  response.json(getStatus());
});

app.post("/api/repair", (request, response) => {
  const amount = Number.parseInt(request.body.amount, 10);
  if (!Number.isInteger(amount) || amount < 1 || amount > 20) {
    const message = "Repair amount must be a whole number from 1 to 20.";
    errorManager.report("invalid-repair", message);
    response.status(400).json({ error: message });
    return;
  }
  errorManager.resolve("invalid-repair");
  applyFailure("Dashboard repair", -Math.min(amount, state.severity), true);
  response.json(getStatus());
});

const webhookConfig = config.webhook || {};
if (webhookConfig.enable_streamlabs) {
  app.post("/webhook/streamlabs", (request, response) => {
    const secret =
      process.env.STREAMLABS_SECRET || webhookConfig.streamlabs_secret;
    const suppliedSecret = request.query.token || request.headers["x-secret"];
    if (secret && suppliedSecret !== secret) {
      errorManager.report(
        "streamlabs-auth",
        "Streamlabs webhook authentication failed.",
      );
      response.status(401).send("Unauthorized");
      return;
    }
    errorManager.resolve("streamlabs-auth");

    const payload = request.body;
    const amount = Number.parseFloat(
      (payload.for && payload.for.amount) ||
        (payload.message && payload.message.amount) ||
        payload.amount,
    );
    if (!Number.isFinite(amount) || amount < 0) {
      errorManager.report(
        "streamlabs-payload",
        "Streamlabs sent an invalid donation amount.",
      );
      response.status(400).send("Invalid donation amount");
      return;
    }
    errorManager.resolve("streamlabs-payload");
    const donor = payload.from || payload.name || "viewer";
    const currency = payload.currency || "USD";
    applyFailure(
      `Streamlabs donation: ${donor} (${amount} ${currency})`,
      severityForEvent(amount, 2),
    );
    response.sendStatus(200);
  });
}

if (webhookConfig.enable_streamelements) {
  app.post("/webhook/streamelements", (request, response) => {
    const payload = request.body;
    if (payload.type === "tip") {
      const amount = Number.parseFloat(payload.data && payload.data.amount);
      if (!Number.isFinite(amount) || amount < 0) {
        errorManager.report(
          "streamelements-payload",
          "StreamElements sent an invalid tip amount.",
        );
        response.status(400).send("Invalid tip amount");
        return;
      }
      errorManager.resolve("streamelements-payload");
      const donor = payload.data.username || payload.data.displayName || "viewer";
      const currency = payload.data.currency || "USD";
      applyFailure(
        `StreamElements tip: ${donor} (${amount} ${currency})`,
        severityForEvent(amount, 2),
      );
    } else {
      errorManager.resolve("streamelements-payload");
    }
    response.sendStatus(200);
  });
}

app.get("/api/errors", (request, response) => {
  response.json({ errors: errorManager.list() });
});

app.get("/api/errors/log", (request, response) => {
  try {
    const log = fs.readFileSync(path.join(appDirectory, "log.txt"), "utf8");
    errorManager.resolve("error-log-read");
    response.type("text/plain").send(log);
  } catch (error) {
    errorManager.report("error-log-read", "Could not read log.txt.", error);
    response.status(500).send("Could not read log.txt.");
  }
});

app.post("/api/xplane/action-result", (request, response) => {
  const { id, ok, message } = request.body;
  const action = pendingActionResults.get(id);
  if (!Number.isInteger(id) || typeof ok !== "boolean" || !action) {
    response.status(400).json({ error: "A pending action ID and result are required." });
    return;
  }
  pendingActionResults.delete(id);
  const errorCode = `xplane-failure-apply:${
    action.cmd === "repair" ? "repair" : action.failure_id
  }`;
  if (ok) {
    errorManager.resolve(errorCode);
    if (action.cmd === "repair") {
      errorManager.resolve("xplane-action-queue-overflow");
      const failureIds = new Set(
        Object.values(FAILURE_TIERS)
          .flat()
          .map((failure) => failure.id),
      );
      for (const failureId of failureIds) {
        errorManager.resolve(`xplane-failure-apply:${failureId}`);
      }
    }
    recordEvent("X-Plane 12", message || `Action ${id} applied.`);
  } else {
    errorManager.report(errorCode, message || `Action ${id} failed.`);
  }
  response.sendStatus(204);
});

app.use((error, request, response, next) => {
  const code = `request:${request.path}`;
  errorManager.report(code, `Request to ${request.path} failed.`, error);
  response
    .status(error.status || 500)
    .json({ error: "Request failed. See log.txt for details." });
});

process.on("unhandledRejection", (error) => {
  errorManager.report("unhandled-rejection", "An unexpected background operation failed.", error);
});

const panelMonitor = setInterval(() => {
  if (enabled && Date.now() - lastXplaneHeartbeat > 6000) {
    errorManager.report(
      "xplane-panel-connection",
      "SkykingBot cannot reach the FlyWithLua panel. Start X-Plane 12 and verify SkykingBot.lua is installed in FlyWithLua/Scripts.",
    );
  }
}, 2000);
panelMonitor.unref();

const port = 3000;
const server = app.listen(port, "127.0.0.1", () => {
  logger.log(`[Dashboard] Open http://127.0.0.1:${port}`);
  if (process.argv.includes("--open-dashboard")) {
    childProcess.exec(`start "" "http://127.0.0.1:${port}"`);
  }
});
server.on("error", (error) => {
  errorManager.report("dashboard-listen", `Could not listen on local port ${port}.`, error);
  process.exitCode = 1;
});

initializeTwitchAuthorization().catch((error) => {
  twitchStatus = "Authorization required";
  errorManager.report(
    "twitch-authorization",
    "Could not initialize Twitch authorization. Reconnect your Twitch account.",
    error,
  );
});

function shutdown() {
  saveState();
  if (twitchClient) twitchClient.disconnect().catch(() => {});
  server.close(() => process.exit(0));
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
