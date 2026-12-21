const fs = require("fs");

class ErrorManager {
  constructor(logPath, secrets = []) {
	this.logPath = logPath;
	this.secrets = secrets.filter(
	  (secret) => typeof secret === "string" && secret.length > 0,
	);
	this.active = new Map();
	this.sequence = 1;

	if (!fs.existsSync(logPath)) {
	  fs.writeFileSync(logPath, "SkykingBot error log\n", { flag: "wx" });
	}
  }

  addSecret(secret) {
	if (
	  typeof secret === "string" &&
	  secret.length > 0 &&
	  !this.secrets.includes(secret)
	) {
	  this.secrets.push(secret);
	}
  }

  sanitize(value) {
	let message = String(value || "Unknown error");
	for (const secret of this.secrets) {
	  message = message.split(secret).join("[REDACTED]");
	}
	return message.replace(/[\r\n]+/g, " ").slice(0, 2000);
  }

  report(code, message, cause) {
	const detail = this.sanitize(
	  cause && (cause.stack || cause.message)
		? `${message}: ${cause.stack || cause.message}`
		: message,
	);
	const current = this.active.get(code);

	if (current && current.message === detail) return current;

	const error = {
	  id: this.sequence++,
	  code: this.sanitize(code),
	  message: detail,
	  timestamp: new Date().toISOString(),
	};
	this.active.set(code, error);

	try {
	  fs.appendFileSync(
		this.logPath,
		`\n[${error.timestamp}] ERROR ${error.code}\n${error.message}\n`,
	  );
	  this.active.delete("error-log-write");
	} catch (writeError) {
	  console.error("SkykingBot could not write log.txt:", writeError.message);
	  this.active.set("error-log-write", {
		id: this.sequence++,
		code: "error-log-write",
		message: `Could not write ${this.logPath}: ${writeError.message}`,
		timestamp: new Date().toISOString(),
	  });
	}

	console.error(`[SkykingBot] ${error.code}: ${error.message}`);
	return error;
  }

  resolve(code) {
	return this.active.delete(code);
  }

  list() {
	return Array.from(this.active.values()).sort((left, right) =>
	  left.timestamp.localeCompare(right.timestamp),
	);
  }
}

module.exports = ErrorManager;
