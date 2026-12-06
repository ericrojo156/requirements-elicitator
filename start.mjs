import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";

// Starts the app with Electron. Some editors' terminals set ELECTRON_RUN_AS_NODE, which makes Electron start as
// plain Node and never open a window, so the app is started without it.
const here = path.dirname(fileURLToPath(import.meta.url));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const app = spawn(electron, [here, ...process.argv.slice(2)], { stdio: "inherit", env });
app.on("error", (error) => {
  console.error(`Could not start Electron: ${error.message}. Run "npm install" in this folder first.`);
  process.exit(1);
});
app.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
