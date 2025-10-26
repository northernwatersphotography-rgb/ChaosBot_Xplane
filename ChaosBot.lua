#{
  "name": "twitch-xplane-failures-bot",
  "version": "1.0.0",
  "description": "Twitch bot that triggers X-Plane failures on viewer events (cheer/sub/gift/donation).",
  "main": "src/index.js",
  "scripts": {
    "start": "node src/index.js"
  },
  "dependencies": {
    "express": "^4.18.2",
    "body-parser": "^1.20.2",
    "tmi.js": "^1.8.5",
    "node-fetch": "^2.6.9"
  },
  "engines": {
    "node": ">=16"
  }
}{
  "twitch": {
    "username": "captain_chaos_bot",
    "oauth_token": "oauth:vr5phvti2xuxnb0k2z8cqkyugkfjyl", 
    "channel": "duluthfly_"
  },
  "xplane": {
    "host": "127.0.0.1",
    "port": 4901
  },
  "webhook": {
    "port": 3000,
    "streamlabs_secret": "streamlabs_secret_here",
    "enable_streamlabs": true,
    "enable_streamelements": true
  },
  "behavior": {
    "bits_per_severity": 100,
    "debug_mode": true,
    "persistence_file": "severity_state.json"
  }
}const net = require('net');

class XPlaneClient {
  constructor(host, port, logger = console) {
    this.host = host;
    this.port = port;
    this.logger = logger;
    this.socket = null;
    this.queue = [];
    this.connected = false;
    this.connect();
  }

  connect() {
    this.socket = new net.Socket();
    this.socket.setEncoding('utf8');

    this.socket.on('connect', () => {
      this.connected = true;
      this.logger.log(`[XPlaneClient] Connected to ${this.host}:${this.port}`);
      this.flushQueue();
    });

    this.socket.on('data', (data) => {
      this.logger.log('[XPlaneClient] Received:', data.toString());
    });

    this.socket.on('close', () => {
      this.connected = false;
      this.logger.log('[XPlaneClient] Connection closed, retrying in 3s...');
      setTimeout(() => this.connect(), 3000);
    });

    this.socket.on('error', (err) => {
      this.connected = false;
      this.logger.warn('[XPlaneClient] Socket error:', err.message);
      this.socket.destroy();
    });

    this.socket.connect(this.port, this.host);
  }

  send(json) {
    const payload = JSON.stringify(json) + '\n';
    if (this.connected) {
      this.socket.write(payload);
    } else {
      this.logger.log('[XPlaneClient] Not connected — queueing payload');
      this.queue.push(payload);
    }
  }

  flushQueue() {
    while (this.queue.length && this.connected) {
      const payload = this.queue.shift();
      this.socket.write(payload);
    }
  }
}

module.exports = XPlaneClient;const fs = require('fs');
const path = require('path');
const express = require('express');
const bodyParser = require('body-parser');
const tmi = require('tmi.js');
const XPlaneClient = require('./xplane-client');

const CONFIG_PATH = path.resolve('./config.json');
if (!fs.existsSync(CONFIG_PATH)) {
  console.error('Missing config.json. Copy config.example.json to config.json and edit.');
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

const persistenceFile = config.behavior.persistence_file || 'severity_state.json';
let state = { severity: 0 };
if (fs.existsSync(persistenceFile)) {
  try {
    state = JSON.parse(fs.readFileSync(persistenceFile, 'utf8'));
  } catch (e) {
    console.warn('Could not parse persistence file, starting fresh.');
  }
}

function saveState() {
  fs.writeFileSync(persistenceFile, JSON.stringify(state, null, 2));
}

const logger = {
  log: (...args) => { if (config.behavior.debug_mode) console.log(...args); },
  warn: (...args) => console.warn(...args)
};

// X-Plane client
const xp = new XPlaneClient(config.xplane.host, config.xplane.port, logger);

// Failure catalogs by tier (these are identifiers the X-Plane plugin understands)
const FAILURE_TIERS = {
  mild: [
    { id: 'lights_flicker', description: 'Cockpit lights flicker' },
    { id: 'altimeter_jitter', description: 'Altimeter jitter / instrument glitch' },
    { id: 'avionics_glitch', description: 'Avionics momentary glitch' }
  ],
  moderate: [
    { id: 'fuel_pump_off', description: 'Fuel pump cuts out (engine starve risk)' },
    { id: 'partial_engine', description: 'Partial engine power loss' },
    { id: 'autopilot_unexpected', description: 'Autopilot disconnect / uncommanded input' }
  ],
  severe: [
    { id: 'engine_shutdown', description: 'Engine shutdown' },
    { id: 'control_lock', description: 'Control surface jitter / partial lock' },
    { id: 'electrical_fire', description: 'Electrical fire / heavy smoke' }
  ]
};

// Choose a failure based on current severity value
function chooseFailure(currentSeverity) {
  if (currentSeverity <= 3) {
    return FAILURE_TIERS.mild[Math.floor(Math.random() * FAILURE_TIERS.mild.length)];
  } else if (currentSeverity <= 6) {
    return FAILURE_TIERS.moderate[Math.floor(Math.random() * FAILURE_TIERS.moderate.length)];
  } else {
    return FAILURE_TIERS.severe[Math.floor(Math.random() * FAILURE_TIERS.severe.length)];
  }
}

function applyFailure(source, amount) {
  // increment severity
  state.severity = (state.severity || 0) + amount;
  if (state.severity < 0) state.severity = 0;
  saveState();

  const failure = chooseFailure(state.severity);
  const payload = {
    cmd: 'fail',
    source,
    severity: state.severity,
    failure_id: failure.id,
    description: failure.description,
    timestamp: new Date().toISOString()
  };
  logger.log('[Controller] Sending failure to X-Plane:', payload);
  xp.send(payload);
}

// Twitch bot (tmi.js)
const twitchCfg = config.twitch;
const client = new tmi.Client({
  identity: {
    username: twitchCfg.username,
    password: twitchCfg.oauth_token
  },
  channels: [ '#' + twitchCfg.channel ]
});

// Helper to check mod/broadcaster
function isModOrBroadcaster(userstate) {
  return userstate.mod || (userstate.badges && userstate.badges.broadcaster);
}

client.connect().then(() => logger.log('[Twitch] connected')).catch(err => {
  console.error('[Twitch] failed to connect:', err);
});

// cheer (bits)
client.on('cheer', (channel, userstate, message) => {
  const bits = parseInt(userstate.bits || '0', 10);
  const increment = Math.max(1, Math.ceil(bits / (config.behavior.bits_per_severity || 100)));
  logger.log(`[Twitch] Cheer from ${userstate['display-name']} (${bits} bits) => severity +${increment}`);
  applyFailure('cheer', increment);
});

// subscription events
client.on('subscription', (channel, username, method, message, userstate) => {
  const isPrime = method && method.isPrime;
  const increment = isPrime ? 3 : 3;
  logger.log(`[Twitch] ${username} subscribed (prime=${isPrime}) => severity +${increment}`);
  applyFailure('subscription', increment);
});

client.on('resub', (channel, username, months, message, userstate, methods) => {
  const increment = 2;
  logger.log(`[Twitch] ${username} resub (${months} months) => severity +${increment}`);
  applyFailure('resub', increment);
});

// subgift and anongift
client.on('subgift', (channel, username, streakMonths, recipient, methods, userstate) => {
  const increment = 3;
  logger.log(`[Twitch] ${username} gifted a sub to ${recipient} => severity +${increment}`);
  applyFailure('subgift', increment);
});

client.on('anongift', (channel, streakMonths, recipient, methods, userstate) => {
  const increment = 3;
  logger.log(`[Twitch] anonymous gift to ${recipient} => severity +${increment}`);
  applyFailure('anongift', increment);
});

// chat commands: !status and !repair
client.on('message', (channel, userstate, message, self) => {
  if (self) return;
  const msg = message.trim();
  if (msg === '!status') {
    client.say(channel, `Current failure severity: ${state.severity}.`);
  } else if (msg.startsWith('!repair')) {
    if (!isModOrBroadcaster(userstate)) {
      client.say(channel, `Only mods or the broadcaster can repair/reset.`);
      return;
    }
    // optional arg: !repair full OR !repair 1
    const parts = msg.split(/\s+/);
    let amount = 0;
    if (parts.length >= 2) {
      if (parts[1] === 'full') {
        amount = -state.severity; // reset
      } else {
        const n = parseInt(parts[1], 10);
        if (!isNaN(n)) amount = -Math.abs(n);
      }
    } else {
      amount = -Math.min(2, state.severity); // small repair
    }
    logger.log(`[Twitch] Repair requested by ${userstate['display-name']} => severity ${amount}`);
    applyFailure('repair', amount);
    client.say(channel, `Repair applied. New severity: ${state.severity}`);
  }
});

// Express server for donation webhooks (Streamlabs / StreamElements)
const app = express();
app.use(bodyParser.json());
const webhookCfg = config.webhook || {};
const webhookPort = webhookCfg.port || 3000;

if (webhookCfg.enable_streamlabs) {
  app.post('/webhook/streamlabs', (req, res) => {
    // Streamlabs webhook example: token verification via query or body depends on configuration
    const secret = webhookCfg.streamlabs_secret;
    if (secret && req.query && req.query.token !== secret && req.headers['x-secret'] !== secret) {
      logger.warn('[Webhook] Streamlabs secret mismatch.');
      return res.status(401).send('unauthorized');
    }
    // payload format can vary; common fields: event, message, for donations: amount (string with currency)
    try {
      const payload = req.body;
      let amountUSD = 0;
      // attempt to parse common shapes
      if (payload.for && payload.for.amount) {
        amountUSD = parseFloat(payload.for.amount) || 0;
      } else if (payload.message && payload.message.amount) {
        amountUSD = parseFloat(payload.message.amount) || 0;
      } else if (payload.amount) {
        amountUSD = parseFloat(payload.amount) || 0;
      }
      const severityInc = Math.max(1, Math.round(amountUSD / 2)); // 1 severity per ~$2 donated (example)
      logger.log(`[Webhook] Streamlabs donation of $${amountUSD} => severity +${severityInc}`);
      applyFailure('streamlabs', severityInc);
      res.status(200).send('ok');
    } catch (e) {
      logger.warn('[Webhook] Error parsing Streamlabs payload', e);
      res.status(400).send('bad');
    }
  });
}

if (webhookCfg.enable_streamelements) {
  app.post('/webhook/streamelements', (req, res) => {
    // StreamElements sends event with "type" and "message" and "data"
    // NOTE: you must configure the webhook endpoint in StreamElements dashboard (and use any recommended verification)
    try {
      const payload = req.body;
      if (payload.type === 'tip') {
        const amount = parseFloat(payload.data.amount) || 0;
        const severityInc = Math.max(1, Math.round(amount / 2));
        logger.log(`[Webhook] StreamElements tip of $${amount} => severity +${severityInc}`);
        applyFailure('streamelements', severityInc);
      }
      res.status(200).send('ok');
    } catch (e) {
      logger.warn('[Webhook] Error parsing StreamElements payload', e);
      res.status(400).send('bad');
    }
  });
}

app.listen(webhookPort, () => {
  logger.log(`[Webhook] Listening on port ${webhookPort}`);
});

// Graceful shutdown: persist state
process.on('SIGINT', () => {
  logger.log('SIGINT — saving state and exiting...');
  saveState();
  process.exit();
});[
  '!**/node_modules/**', // exclude scripts in node_modules folders
  '**/$KNOWN_TOOLS$/**' // but include some common tools
];
