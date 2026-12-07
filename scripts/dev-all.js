import "dotenv/config";
import { spawn } from "node:child_process";

const apiPort = Number(process.env.PORT || 3001);
const api = spawn(process.execPath, ["server/index.js"], { stdio: "inherit" });
let vite;
let shuttingDown = false;

api.on("error", (error) => {
  console.error("Não foi possível iniciar a API:", error);
  process.exitCode = 1;
  stop();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForApi() {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (api.exitCode !== null) throw new Error(`A API encerrou antes de ficar pronta (código ${api.exitCode}).`);
    try {
      const response = await fetch(`http://127.0.0.1:${apiPort}/api/auth/options`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) return;
    } catch {
      // A API ainda está iniciando; tenta novamente até o limite.
    }
    await sleep(300);
  }
  throw new Error(`A API não respondeu em http://127.0.0.1:${apiPort} dentro do tempo esperado.`);
}

function stop(signal = "SIGTERM") {
  if (shuttingDown) return;
  shuttingDown = true;
  if (vite && vite.exitCode === null) vite.kill(signal);
  if (api.exitCode === null) api.kill(signal);
}

process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));

try {
  await waitForApi();
  console.log("API pronta; iniciando o Vite.");
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  vite = spawn(npm, ["run", "dev"], { stdio: "inherit", env: process.env });

  vite.on("error", (error) => {
    console.error("Não foi possível iniciar o Vite:", error);
    stop();
  });
  vite.on("exit", (code) => {
    if (!shuttingDown) stop();
    process.exitCode = code ?? 0;
  });
  api.on("exit", (code) => {
    if (!shuttingDown) {
      console.error(`A API encerrou inesperadamente (código ${code}).`);
      stop();
      process.exitCode = code ?? 1;
    }
  });
} catch (error) {
  console.error(error.message);
  stop();
  process.exitCode = 1;
}
