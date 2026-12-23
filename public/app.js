const setupPanel = document.querySelector("#setup");
const dashboard = document.querySelector("#dashboard");
const activation = document.querySelector("#activation");
const dashboardError = document.querySelector("#dashboard-error");
const authorizeTwitch = document.querySelector("#authorize-twitch");
const reauthorizeTwitch = document.querySelector("#reauthorize-twitch");
const errorAuthorizeTwitch = document.querySelector("#error-authorize-twitch");
const errorDialog = document.querySelector("#error-dialog");
let updatingActivation = false;
let errorDialogOpen = false;
let activeErrors = [];

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...options.headers },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(result.error || `Request failed (${response.status}).`);
  return result;
}

function renderEvents(events) {
  const list = document.querySelector("#events");
  list.replaceChildren();
  if (!events.length) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "Waiting for activity…";
    list.append(empty);
    return;
  }

  for (const event of events) {
    const item = document.createElement("li");
    const time = document.createElement("time");
    time.textContent = new Date(event.timestamp).toLocaleTimeString();
    const source = document.createElement("span");
    source.className = "event-source";
    source.textContent = event.source;
    const detail = document.createElement("span");
    detail.textContent = event.failureId
      ? `${event.detail} (${event.failureId})`
      : event.detail;
    const level = document.createElement("span");
    level.className = "event-level";
    level.textContent = `Severity ${event.severity}`;
    item.append(time, source, detail, level);
    list.append(item);
  }
}

function renderSystems(systems = []) {
  const list = document.querySelector("#systems");
  list.replaceChildren();
  for (const system of systems) {
    const readout = document.createElement("article");
    readout.className = "system-readout";
    readout.dataset.status = system.status;
    const label = document.createElement("span");
    label.className = "metric-label";
    label.textContent = system.label;
    const status = document.createElement("strong");
    status.textContent = system.status;
    const value = document.createElement("span");
    value.className = "system-value";
    value.textContent =
      system.value === null ? "DATAREF --" : `DATAREF ${system.value}`;
    readout.append(label, status, value);
    list.append(readout);
  }
}

function renderErrors(errors = []) {
  activeErrors = errors;
  const list = document.querySelector("#error-list");
  const title = document.querySelector("#error-title");
  const description = document.querySelector("#error-description");
  const closeButton = document.querySelector("#close-error");
  const canReconnect = errors.some(
    (error) =>
      error.code === "twitch-authorization" ||
      error.code === "twitch-token-renewal",
  );
  errorAuthorizeTwitch.hidden = !canReconnect;

  if (errors.length > 0) errorDialogOpen = true;
  errorDialog.hidden = !errorDialogOpen;
  list.replaceChildren();
  closeButton.hidden = errors.length > 0;

  if (errors.length === 0) {
    title.textContent = "All errors corrected";
    description.textContent =
      "The active issues are resolved. You can now close this window.";
    return;
  }

  title.textContent = "Correct the active errors to continue";
  description.textContent =
    "This window cannot be closed while an error is active. Correct the listed issue; the window will then allow you to close it.";
  for (const error of errors) {
    const item = document.createElement("li");
    const code = document.createElement("strong");
    code.textContent = error.code;
    const message = document.createElement("p");
    message.textContent = error.message;
    item.append(code, message);
    list.append(item);
  }
}

function render(status) {
  renderErrors(status.errors || []);
  setupPanel.hidden = status.configured;
  dashboard.hidden = !status.configured;
  authorizeTwitch.hidden = !status.oauthConfigured;
  reauthorizeTwitch.hidden = !status.oauthConfigured || !status.configured;
  if (!status.configured) return;

  activation.value = status.enabled ? "1" : "0";
  document.querySelector("#activation-switch").dataset.enabled = String(
    status.enabled,
  );
  document.querySelector("#state-title").textContent = status.enabled
    ? "Bot is on"
    : "Bot is off";
  document.querySelector("#switch-label").textContent = status.enabled
    ? "ON"
    : "OFF";
  document.querySelector("#channel-label").textContent =
    `Channel: ${status.channel ? `#${status.channel}` : "not set"}`;
  document.querySelector("#twitch-status").textContent = status.twitchStatus;
  document.querySelector("#twitch-detail").textContent = status.configured
    ? `Signed in as ${status.authorizedUser}; monitoring #${status.channel}`
    : "Connection status";
  document.querySelector("#xplane-status").textContent = status.xplaneConnected
    ? "Connected"
    : "Waiting";
  document.querySelector("#xplane-detail").textContent = status.panelConnected
    ? "FlyWithLua panel connected"
    : "FlyWithLua panel not detected";
  document.querySelector("#streamlabs-status").textContent =
    status.streamlabsChatbotConnected ? "Connected" : "Not detected";
  document.querySelector("#streamlabs-detail").textContent =
    status.streamlabsChatbotConnected
      ? "Streamlabs Chatbot script is active"
      : "Enable the SkykingBot bridge script";
  document.querySelector("#severity").textContent = String(status.severity);
  renderSystems(status.systems);
  renderEvents(status.events);
}

async function refresh() {
  try {
    render(await request("/api/status"));
    dashboardError.textContent = "";
  } catch (error) {
    dashboardError.textContent = error.message;
    renderErrors([
      {
        code: "dashboard-connection",
        message:
          "Cannot reach SkykingBot. Start the bot service and check log.txt.",
      },
    ]);
  }
}

activation.addEventListener("input", async () => {
  if (updatingActivation) return;
  updatingActivation = true;
  activation.disabled = true;
  try {
    render(
      await request("/api/toggle", {
        method: "POST",
        body: JSON.stringify({ enabled: activation.value === "1" }),
      }),
    );
  } catch (error) {
    dashboardError.textContent = error.message;
  } finally {
    activation.disabled = false;
    updatingActivation = false;
  }
});

document.querySelector("#close-error").addEventListener("click", async () => {
  try {
    const status = await request("/api/status");
    renderErrors(status.errors || []);
    if (activeErrors.length > 0) return;
    errorDialogOpen = false;
    errorDialog.hidden = true;
  } catch (error) {
    dashboardError.textContent = error.message;
  }
});

document.querySelector("#copy-log").addEventListener("click", async () => {
  const status = document.querySelector("#copy-status");
  try {
    const response = await fetch("/api/errors/log");
    if (!response.ok) throw new Error("Could not read log.txt.");
    const log = await response.text();
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(log);
    } else {
      const field = document.createElement("textarea");
      field.value = log;
      field.setAttribute("readonly", "");
      field.style.position = "fixed";
      field.style.opacity = "0";
      document.body.append(field);
      field.select();
      const copied = document.execCommand("copy");
      field.remove();
      if (!copied) {
        throw new Error("Clipboard access was denied by the browser.");
      }
    }
    status.textContent = "Error log copied.";
  } catch (error) {
    status.textContent = error.message;
  }
});

document.querySelector("#repair").addEventListener("click", async () => {
  try {
    render(
      await request("/api/repair", {
        method: "POST",
        body: JSON.stringify({ amount: 2 }),
      }),
    );
    dashboardError.textContent = "";
  } catch (error) {
    dashboardError.textContent = error.message;
  }
});

document
  .querySelector("#setup-form")
  .addEventListener("submit", async (event) => {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const errorLabel = document.querySelector("#setup-error");
    try {
      render(
        await request("/api/twitch/settings", {
          method: "POST",
          body: JSON.stringify({
            clientId: form.get("clientId"),
            clientSecret: form.get("clientSecret"),
            channel: form.get("channel"),
          }),
        }),
      );
      errorLabel.textContent = "App settings saved on this computer.";
      formElement.elements.clientSecret.value = "";
    } catch (error) {
      errorLabel.textContent = error.message;
    }
  });

const authorizationResult = new URLSearchParams(window.location.search).get("twitch");
if (authorizationResult) {
  const messages = {
    connected: "Twitch account authorized successfully.",
    app_setup_required: "Save your Twitch application settings first.",
    authorization_denied: "Twitch authorization was denied. Approve the requested permissions to connect.",
    authorization_failed: "Twitch authorization failed. Check log.txt and verify your callback URL and app credentials.",
  };
  document.querySelector("#authorization-status").textContent =
    messages[authorizationResult] || "Twitch authorization could not be completed.";
  window.history.replaceState({}, document.title, window.location.pathname);
}

refresh();
setInterval(refresh, 1500);
