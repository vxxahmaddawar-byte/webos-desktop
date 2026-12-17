import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";

/*
 * Tiny global chat relay.
 *
 * Every browser that opens the chat app and connects to this server joins the
 * same room: messages are broadcast to all of them and the last few are kept
 * in memory so a new arrival can catch up. Nothing is written to disk.
 */

const HISTORY_LIMIT = 80;
const MAX_TEXT = 500;
const MAX_NAME = 24;
const MAX_PAYLOAD = 16 * 1024;
const MIN_GAP_MS = 250;
const BURST_WINDOW_MS = 10_000;
const BURST_LIMIT = 12;

function cleanName(value) {
	if (typeof value !== "string") return "";
	return value
		.replace(/[\u0000-\u001f\u007f]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, MAX_NAME);
}

function cleanText(value) {
	if (typeof value !== "string") return "";
	return value
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
		.trim()
		.slice(0, MAX_TEXT);
}

export function attachChat(server) {
	const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
	const history = [];
	const sessions = new WeakMap();

	function send(ws, payload) {
		if (ws.readyState !== 1) return;
		try {
			ws.send(JSON.stringify(payload));
		} catch {}
	}

	function broadcast(payload) {
		const data = JSON.stringify(payload);
		for (const client of wss.clients) {
			if (client.readyState !== 1) continue;
			try {
				client.send(data);
			} catch {}
		}
	}

	function online() {
		let n = 0;
		for (const client of wss.clients) if (client.readyState === 1) n++;
		return n;
	}

	wss.on("connection", (ws) => {
		const session = {
			id: randomUUID(),
			name: "",
			lastSent: 0,
			lastTyping: 0,
			burstStart: 0,
			burst: 0,
		};
		sessions.set(ws, session);
		ws.isAlive = true;
		ws.on("pong", () => {
			ws.isAlive = true;
		});

		send(ws, { type: "init", you: session.id, history, online: online() });
		broadcast({ type: "presence", online: online() });

		ws.on("message", (raw) => {
			let msg;
			try {
				msg = JSON.parse(raw.toString());
			} catch {
				return;
			}
			if (!msg || typeof msg !== "object") return;

			if (msg.type === "hello") {
				session.name = cleanName(msg.name) || "Guest";
				send(ws, { type: "hello", name: session.name });
				return;
			}

			if (msg.type === "typing") {
				// The client already debounces; this just blocks abuse.
				if (msg.active) {
					const now = Date.now();
					if (now - session.lastTyping < 250) return;
					session.lastTyping = now;
				}
				broadcast({
					type: "typing",
					authorId: session.id,
					name: session.name || "Guest",
					active: !!msg.active,
				});
				return;
			}

			if (msg.type !== "msg") return;

			const text = cleanText(msg.text);
			if (!text) return;

			const now = Date.now();
			if (now - session.burstStart > BURST_WINDOW_MS) {
				session.burstStart = now;
				session.burst = 0;
			}
			session.burst++;
			if (now - session.lastSent < MIN_GAP_MS || session.burst > BURST_LIMIT) {
				send(ws, { type: "error", code: "rate", message: "You're sending messages too quickly." });
				return;
			}
			session.lastSent = now;

			const entry = {
				id: randomUUID(),
				authorId: session.id,
				name: session.name || "Guest",
				text,
				ts: now,
			};
			history.push(entry);
			if (history.length > HISTORY_LIMIT) history.shift();
			broadcast({ type: "msg", ...entry });
		});

		ws.on("close", () => {
			sessions.delete(ws);
			broadcast({ type: "presence", online: online() });
		});

		ws.on("error", () => {
			try {
				ws.terminate();
			} catch {}
		});
	});

	// Drop half-open sockets so the online count stays honest.
	const heartbeat = setInterval(() => {
		for (const ws of wss.clients) {
			if (ws.isAlive === false) {
				ws.terminate();
				continue;
			}
			ws.isAlive = false;
			try {
				ws.ping();
			} catch {}
		}
	}, 30_000);
	heartbeat.unref?.();

	// Handles the HTTP upgrade for /chat. Returns true when it took the socket.
	function handleUpgrade(req, socket, head) {
		let pathname;
		try {
			pathname = new URL(req.url || "/", "http://localhost").pathname;
		} catch {
			return false;
		}
		if (pathname !== "/chat") return false;

		// Same-origin only (browsers always send Origin for WebSockets).
		const origin = req.headers.origin;
		if (origin) {
			let originHost = "";
			try {
				originHost = new URL(origin).host;
			} catch {}
			if (originHost !== req.headers.host) {
				socket.destroy();
				return true;
			}
		}

		wss.handleUpgrade(req, socket, head, (ws) => {
			wss.emit("connection", ws, req);
		});
		return true;
	}

	return handleUpgrade;
}
