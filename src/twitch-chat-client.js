const { EventEmitter } = require("node:events");
const WebSocket = require("ws");

const TWITCH_IRC_URL = "wss://irc-ws.chat.twitch.tv:443";
const RECONNECT_DELAY_MS = 5000;

function decodeTagValue(value) {
  const escapedCharacters = {
    ":": ";",
    s: " ",
    "\\": "\\",
    r: "\r",
    n: "\n",
  };
  return value.replace(/\\([:s\\rn])/g, (match, character) =>
    escapedCharacters[character],
  );
}

function parseIrcMessage(line) {
  let rest = line;
  const tags = {};
  let prefix = "";

  if (rest.startsWith("@")) {
    const separator = rest.indexOf(" ");
    if (separator === -1) return null;
    for (const tag of rest.slice(1, separator).split(";")) {
      const equals = tag.indexOf("=");
      const key = equals === -1 ? tag : tag.slice(0, equals);
      tags[key] = equals === -1 ? "" : decodeTagValue(tag.slice(equals + 1));
    }
    rest = rest.slice(separator + 1);
  }

  if (rest.startsWith(":")) {
    const separator = rest.indexOf(" ");
    if (separator === -1) return null;
    prefix = rest.slice(1, separator);
    rest = rest.slice(separator + 1);
  }

  const commandEnd = rest.indexOf(" ");
  const command = commandEnd === -1 ? rest : rest.slice(0, commandEnd);
  rest = commandEnd === -1 ? "" : rest.slice(commandEnd + 1);
  const params = [];

  while (rest.length > 0) {
    if (rest.startsWith(":")) {
      params.push(rest.slice(1));
      break;
    }
    const separator = rest.indexOf(" ");
    if (separator === -1) {
      params.push(rest);
      break;
    }
    params.push(rest.slice(0, separator));
    rest = rest.slice(separator + 1).replace(/^ +/, "");
  }

  return { tags, prefix, command: command.toUpperCase(), params };
}

function parseBadges(value = "") {
  const badges = {};
  for (const badge of value.split(",")) {
    if (!badge) continue;
    const [name, version] = badge.split("/", 2);
    badges[name] = version || "";
  }
  return badges;
}

class TwitchChatClient extends EventEmitter {
  constructor(options) {
    super();
    this.username = options.identity.username.toLowerCase();
    this.token = options.identity.password.replace(/^oauth:/i, "");
    this.channel = String(options.channels[0] || "")
      .replace(/^#/, "")
      .toLowerCase();
    this.socket = null;
    this.url = options.url || TWITCH_IRC_URL;
    this.connectionPromise = null;
    this.reconnectTimer = null;
    this.shouldReconnect = false;
    this.connected = false;
  }

  connect() {
    this.shouldReconnect = true;
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    if (this.connectionPromise) return this.connectionPromise;

    this.connectionPromise = new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url, {
        handshakeTimeout: 15000,
        perMessageDeflate: false,
      });
      this.socket = socket;
      let opened = false;

      socket.on("open", () => {
        if (socket !== this.socket) return;
        opened = true;
        this._send("PASS oauth:" + this.token);
        this._send("NICK " + this.username);
        this._send("CAP REQ :twitch.tv/tags twitch.tv/commands");
        this._send("JOIN #" + this.channel);
        resolve();
      });
      socket.on("message", (data) => {
        for (const line of data.toString().split(/\r\n/)) {
          if (line) this._handleLine(line);
        }
      });
      socket.on("error", (error) => {
        if (!opened) reject(error);
      });
      socket.on("close", (code, reason) => {
        if (socket === this.socket) this.socket = null;
        this.connectionPromise = null;
        this.connected = false;
        if (!this.shouldReconnect) return;
        this.emit(
          "disconnected",
          reason.toString() || `Twitch IRC connection closed (${code}).`,
        );
        this._scheduleReconnect();
      });
    }).finally(() => {
      this.connectionPromise = null;
    });

    return this.connectionPromise;
  }

  disconnect() {
    this.shouldReconnect = false;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const socket = this.socket;
    this.socket = null;
    if (!socket || socket.readyState === WebSocket.CLOSED) {
      return Promise.resolve();
    }

    if (socket.readyState === WebSocket.OPEN && this.channel) {
      socket.send("PART #" + this.channel);
    }
    return new Promise((resolve) => {
      socket.once("close", resolve);
      socket.close(1000, "Client disconnected");
    });
  }

  say(channel, message) {
    const target = String(channel).replace(/^#/, "").toLowerCase();
    const text = String(message).replace(/[\r\n]+/g, " ").slice(0, 500);
    if (target !== this.channel || !text || !this.socket) return false;
    this._send(`PRIVMSG #${target} :${text}`);
    return true;
  }

  _send(message) {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(message);
      return true;
    }
    return false;
  }

  _scheduleReconnect() {
    if (!this.shouldReconnect || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => {});
    }, RECONNECT_DELAY_MS);
    this.reconnectTimer.unref();
  }

  _handleLine(line) {
    const parsed = parseIrcMessage(line);
    if (!parsed) return;
    const { command, params, prefix, tags } = parsed;

    if (command === "PING") {
      this._send("PONG :" + (params[0] || "tmi.twitch.tv"));
      return;
    }
    if (command === "RECONNECT") {
      if (this.socket) this.socket.close();
      return;
    }
    if (command === "001") {
      if (!this.connected) {
        this.connected = true;
        this.emit("connected");
      }
      return;
    }
    if (command === "NOTICE" && /authentication failed|formatted auth/i.test(params.at(-1) || "")) {
      const reason = params.at(-1) || "Twitch authentication failed.";
      this.shouldReconnect = false;
      this.connected = false;
      this.emit("disconnected", reason);
      if (this.socket) this.socket.close(4001, "Twitch authentication failed.");
      return;
    }

    const channel = params[0] || "";
    if (command === "PRIVMSG") {
      const username = (prefix.split("!")[0] || "").toLowerCase();
      const userstate = {
        ...tags,
        badges: parseBadges(tags.badges),
        mod: tags.mod === "1",
        "display-name": tags["display-name"] || username,
      };
      const message = params[1] || "";
      const bits = Number.parseInt(tags.bits || "0", 10);
      if (bits > 0) this.emit("cheer", channel, userstate);
      this.emit("message", channel, userstate, message, username === this.username);
      return;
    }

    if (command !== "USERNOTICE") return;
    const username =
      tags["msg-param-login"] ||
      tags["display-name"] ||
      prefix.split("!")[0] ||
      "anonymous";
    const months = Number.parseInt(
      tags["msg-param-months"] || tags["msg-param-cumulative-months"] || "1",
      10,
    ) || 1;
    const recipient =
      tags["msg-param-recipient-user-name"] ||
      tags["msg-param-recipient-display-name"] ||
      "viewer";

    switch (tags["msg-id"]) {
      case "sub":
        this.emit("subscription", channel, username);
        break;
      case "resub":
        this.emit("resub", channel, username, months);
        break;
      case "subgift":
      case "anonsubgift":
        if (tags["msg-id"] === "anonsubgift") {
          this.emit("anongift", channel, months, recipient);
        } else {
          this.emit("subgift", channel, username, months, recipient);
        }
        break;
      case "submysterygift":
        this.emit(
          "submysterygift",
          channel,
          username,
          Number.parseInt(tags["msg-param-mass-gift-count"] || "1", 10) || 1,
        );
        break;
      case "raid":
        this.emit(
          "raided",
          channel,
          tags["msg-param-login"] || username,
          Number.parseInt(tags["msg-param-viewerCount"] || "0", 10) || 0,
        );
        break;
    }
  }
}

module.exports = {
  Client: TwitchChatClient,
  parseBadges,
  parseIrcMessage,
};
