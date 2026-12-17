import http from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrap } from "@mercuryworkshop/proxy-bootstrap";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";
import { attachChat } from "./chat.mjs";

const ROOT = fileURLToPath(new URL("./public/", import.meta.url));
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8080);

/*
 * The relay forwards raw TCP on your behalf. Keep it away from private and
 * loopback ranges so a proxied page can't reach services on your machine/LAN.
 */
wisp.options.allow_private_ips = false;
wisp.options.allow_loopback_ips = false;

const { routeRequest, routeUpgrade } = await bootstrap();

const MIME = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".wasm": "application/wasm",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mp3": "audio/mpeg",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".txt": "text/plain; charset=utf-8",
};

function reply(res, status, type, body) {
	res.writeHead(status, {
		"Content-Type": type,
		"Content-Length": Buffer.byteLength(body),
		"Cache-Control": "no-store",
	});
	res.end(body);
}

// Bootstrap's built-in /sw.js doesn't call clients.claim(), so the very first
// page load isn't controlled by the worker and proxied frames can't load until
// a manual refresh. Serving our own worker fixes that (and updates cleanly).
const SW_BODY = `importScripts("/controller/controller.sw.js");

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
	if ($scramjetController.shouldRoute(event)) {
		event.respondWith($scramjetController.route(event));
	}
});
`;

const server = http.createServer(async (req, res) => {
	const rawUrl = req.url || "/";
	if (rawUrl === "/sw.js" || rawUrl.startsWith("/sw.js?")) {
		reply(res, 200, "application/javascript; charset=utf-8", SW_BODY);
		return;
	}

	// Scramjet's bootstrap routes: /bootstrap-init.js, /scram/*, /controller/*,
	// /clients/* and the Wisp upgrade. Returns true when it handled the request.
	if (routeRequest(req, res)) return;

	if (req.method !== "GET" && req.method !== "HEAD") {
		reply(res, 405, "text/plain; charset=utf-8", "Method Not Allowed");
		return;
	}

	let pathname;
	try {
		pathname = decodeURIComponent(new URL(req.url || "/", "http://localhost").pathname);
	} catch {
		reply(res, 400, "text/plain; charset=utf-8", "Bad Request");
		return;
	}

	if (pathname === "/") pathname = "/index.html";
	else if (pathname.endsWith("/")) pathname += "index.html";

	// Resolve inside public/ and reject traversal.
	const filePath = normalize(join(ROOT, pathname));
	const rootPrefix = ROOT.endsWith(sep) ? ROOT : ROOT + sep;
	if (filePath !== ROOT && !filePath.startsWith(rootPrefix)) {
		reply(res, 403, "text/plain; charset=utf-8", "Forbidden");
		return;
	}

	let info;
	try {
		info = await stat(filePath);
	} catch {
		info = null;
	}
	if (!info || !info.isFile()) {
		reply(res, 404, "text/plain; charset=utf-8", "Not Found");
		return;
	}

	const ext = extname(filePath).toLowerCase();
	const isAppShell = pathname === "/index.html" || ext === ".html";
	res.writeHead(200, {
		"Content-Type": MIME[ext] || "application/octet-stream",
		"Content-Length": info.size,
		"Cache-Control": isAppShell ? "no-cache" : "public, max-age=3600",
		"X-Content-Type-Options": "nosniff",
	});
	if (req.method === "HEAD") {
		res.end();
		return;
	}
	createReadStream(filePath).pipe(res);
});

const handleChatUpgrade = attachChat(server);

server.on("upgrade", (req, socket, head) => {
	// Global chat lives at /chat, the Wisp WebSocket at /wisp/.
	if (handleChatUpgrade(req, socket, head)) return;
	if (routeUpgrade(req, socket, head)) return;
	socket.destroy();
});

server.on("error", (err) => {
	if (err.code === "EADDRINUSE") {
		console.error(`Port ${PORT} is already in use. Set PORT to another value, e.g. PORT=8081.`);
	} else {
		console.error(err);
	}
	process.exit(1);
});

server.listen(PORT, HOST, () => {
	console.log("");
	console.log("  webOS + Scramjet");
	console.log(`  App:  http://${HOST}:${PORT}/`);
	console.log(`  Wisp: ws://${HOST}:${PORT}/wisp/`);
	console.log("");
	console.log("  Keep this window open. Press Ctrl+C to stop.");

	if (process.env.AUTO_OPEN === "1" && process.platform === "win32") {
		import("node:child_process").then(({ exec }) => {
			exec(`start "" "http://${HOST}:${PORT}/"`);
		});
	}
});

for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => {
		server.close(() => process.exit(0));
		setTimeout(() => process.exit(0), 1000).unref();
	});
}
