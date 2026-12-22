const assert = require("node:assert/strict");
const { test } = require("node:test");
const { WebSocketServer } = require("ws");
const { Client, parseIrcMessage } = require("../src/twitch-chat-client");

test("IRC parser preserves trailing message text and decodes Twitch tags", () => {
  const message = parseIrcMessage(
    "@display-name=Test\\sPilot;mod=1 :pilot!pilot@pilot.tmi.twitch.tv PRIVMSG #channel :hello : world",
  );

  assert.equal(message.command, "PRIVMSG");
  assert.equal(message.prefix, "pilot!pilot@pilot.tmi.twitch.tv");
  assert.equal(message.params[1], "hello : world");
  assert.equal(message.tags["display-name"], "Test Pilot");
});

test("Twitch IRC messages emit cheer, chat, subscription, gift, raid, and keepalive events", () => {
  const client = new Client({
    identity: { username: "bot", password: "oauth:test-token" },
    channels: ["#channel"],
  });
  const emitted = [];
  const sent = [];
  client.socket = { readyState: 1, send: (line) => sent.push(line) };
  for (const event of [
    "connected",
    "cheer",
    "message",
    "subscription",
    "subgift",
    "anongift",
    "submysterygift",
    "raided",
  ]) {
    client.on(event, (...args) => emitted.push([event, ...args]));
  }

  client._handleLine(":tmi.twitch.tv 001 bot :Welcome");
  client._handleLine("PING :tmi.twitch.tv");
  client._handleLine(
    "@badges=moderator/1,broadcaster/1;bits=250;display-name=Test\\sPilot;mod=1 :pilot!pilot@pilot.tmi.twitch.tv PRIVMSG #channel :hello",
  );
  client._handleLine(
    "@msg-id=sub;display-name=subscriber :tmi.twitch.tv USERNOTICE #channel :welcome",
  );
  client._handleLine(
    "@msg-id=subgift;display-name=gifter;msg-param-recipient-user-name=recipient :tmi.twitch.tv USERNOTICE #channel",
  );
  client._handleLine(
    "@msg-id=anonsubgift;msg-param-recipient-user-name=recipient :tmi.twitch.tv USERNOTICE #channel",
  );
  client._handleLine(
    "@msg-id=submysterygift;display-name=gifter;msg-param-mass-gift-count=5 :tmi.twitch.tv USERNOTICE #channel",
  );
  client._handleLine(
    "@msg-id=raid;msg-param-login=raider;msg-param-viewerCount=42 :tmi.twitch.tv USERNOTICE #channel",
  );

  assert.deepEqual(sent, ["PONG :tmi.twitch.tv"]);
  assert.deepEqual(emitted[0], ["connected"]);
  assert.equal(emitted.find(([event]) => event === "cheer")[2].bits, "250");
  assert.equal(emitted.find(([event]) => event === "message")[3], "hello");
  assert.equal(emitted.find(([event]) => event === "subscription")[2], "subscriber");
  assert.deepEqual(
    emitted.find(([event]) => event === "subgift").slice(1),
    ["#channel", "gifter", 1, "recipient"],
  );
  assert.deepEqual(
    emitted.find(([event]) => event === "anongift").slice(1),
    ["#channel", 1, "recipient"],
  );
  assert.deepEqual(
    emitted.find(([event]) => event === "submysterygift").slice(1),
    ["#channel", "gifter", 5],
  );
  assert.deepEqual(
    emitted.find(([event]) => event === "raided").slice(1),
    ["#channel", "raider", 42],
  );
});

test("authentication failures stop reconnects and report the server notice", () => {
  const client = new Client({
    identity: { username: "bot", password: "oauth:test-token" },
    channels: ["#channel"],
  });
  let closeCall;
  let reason;
  client.socket = {
    close: (...args) => {
      closeCall = args;
    },
  };
  client.shouldReconnect = true;
  client.connected = true;
  client.on("disconnected", (message) => {
    reason = message;
  });

  client._handleLine(
    ":tmi.twitch.tv NOTICE * :Login authentication failed",
  );

  assert.equal(client.shouldReconnect, false);
  assert.equal(client.connected, false);
  assert.equal(reason, "Login authentication failed");
  assert.deepEqual(closeCall, [4001, "Twitch authentication failed."]);
});

test("WebSocket client authenticates, joins chat, responds to PING, and disconnects", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  const received = [];
  let resolvePong;
  let resolveReply;
  let resolvePart;
  const pong = new Promise((resolve) => {
    resolvePong = resolve;
  });
  const reply = new Promise((resolve) => {
    resolveReply = resolve;
  });
  const part = new Promise((resolve) => {
    resolvePart = resolve;
  });
  server.on("connection", (socket) => {
    socket.on("message", (data) => {
      const line = data.toString();
      received.push(line);
      if (line === "PONG :tmi.twitch.tv") resolvePong();
      if (line === "PRIVMSG #channel :test reply") resolveReply();
      if (line === "PART #channel") resolvePart();
      if (line === "JOIN #channel") {
        socket.send(
          ":tmi.twitch.tv 001 bot :Welcome\r\n" +
            "PING :tmi.twitch.tv\r\n" +
            "@badges=;bits=250;display-name=viewer :viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #channel :cheer",
        );
      }
    });
  });

  const client = new Client({
    url: `ws://127.0.0.1:${server.address().port}`,
    identity: { username: "bot", password: "oauth:test-token" },
    channels: ["#channel"],
  });
  t.after(async () => {
    await client.disconnect();
    await new Promise((resolve) => server.close(resolve));
  });

  const connected = new Promise((resolve) => client.once("connected", resolve));
  const cheer = new Promise((resolve) =>
    client.once("cheer", (channel, state) => resolve({ channel, state })),
  );
  await client.connect();
  await Promise.all([connected, cheer]).then(([, result]) => {
    assert.equal(result.channel, "#channel");
    assert.equal(result.state.bits, "250");
  });
  await pong;

  assert.equal(client.say("#channel", "test reply"), true);
  await reply;
  assert.ok(received.includes("PASS oauth:test-token"));
  assert.ok(received.includes("NICK bot"));
  assert.ok(received.includes("CAP REQ :twitch.tv/tags twitch.tv/commands"));
  assert.ok(received.includes("JOIN #channel"));
  assert.ok(received.includes("PONG :tmi.twitch.tv"));
  assert.ok(received.includes("PRIVMSG #channel :test reply"));
  await client.disconnect();
  await part;
  assert.ok(received.includes("PART #channel"));
});
