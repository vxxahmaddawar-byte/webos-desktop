// Build-time cache warmup: bootstrap() downloads the Scramjet/controller
// tarballs into node_modules/.downloads, which is slow at first request.
import { bootstrap } from "@mercuryworkshop/proxy-bootstrap";

await bootstrap();
console.log("Scramjet client packages cached.");
