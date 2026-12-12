import { existsSync } from "node:fs";
import { runMigrations } from "./migrate";

// FX16: the gate sets OPENGMB_GATE=1. It must migrate exactly the URL it passes: no .env file is read and DATABASE_URL is never a fallback.
const fromGate = process.env.OPENGMB_GATE === "1";
const envFile = new URL("../../../.env", import.meta.url).pathname;
if (!fromGate && existsSync(envFile)) process.loadEnvFile(envFile);

const url = fromGate ? process.argv[2] : (process.argv[2] ?? process.env.DATABASE_URL);
if (!url) throw new Error(fromGate ? "the gate must pass the database URL as the first argument" : "DATABASE_URL is not set (or pass a URL as the first argument)");
await runMigrations(url);
console.log("migrations applied");
