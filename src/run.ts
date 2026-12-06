import tls from "node:tls";
import { HerokuClient } from "./heroku.js";

export interface RunResult {
  dyno: string;
  exitCode: number | null;
  output: string;
  truncated: boolean;
  timedOut: boolean;
}

export interface RunOptions {
  env?: Record<string, string>;
  timeoutSeconds?: number;
  maxOutputBytes?: number;
}

// Same marker the Heroku CLI appends for `heroku run --exit-code`.
const EXIT_MARKER = "￿ heroku-command-exit-status: ";
const DEFAULT_TIMEOUT = 600;
const DEFAULT_MAX_OUTPUT = 200_000;

export type Attach = (attachUrl: string, onData: (chunk: Buffer) => void, signal: AbortSignal) => Promise<void>;

/**
 * Runs a command on a one-off dyno of the given app and captures its output.
 * The app is addressed by id and the environment is sent as a JSON object, so
 * nothing the caller supplies is interpreted by a local shell or can retarget
 * the call to a different app.
 */
export async function runOneOff(
  client: HerokuClient,
  appId: string,
  command: string,
  options: RunOptions = {},
  attach: Attach = attachRendezvous,
): Promise<RunResult> {
  if (!command.trim()) throw new Error("command is empty");
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT;
  const maxOutput = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;

  const dyno = await client.post<{ name: string; attach_url: string | null }>(`/apps/${appId}/dynos`, {
    command: `${command}; echo "${EXIT_MARKER}$?"`,
    attach: true,
    type: "run",
    env: options.env ?? {},
    time_to_live: timeoutSeconds + 60,
  });
  if (!dyno?.attach_url) throw new Error("Heroku returned no attach_url for the one-off dyno");

  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutSeconds * 1000);

  const stop = () => client.post(`/apps/${appId}/dynos/${encodeURIComponent(dyno.name)}/actions/stop`, {}).catch(() => undefined);
  try {
    await attach(
      dyno.attach_url,
      (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        // Keep the tail: the exit marker and a task's result line are at the end.
        while (size > maxOutput && chunks.length > 1) {
          size -= chunks.shift()!.length;
          truncated = true;
        }
      },
      controller.signal,
    );
  } catch (e) {
    // The stream is gone but the command may still be running with the app's credentials.
    await stop();
    throw new Error(`lost the connection to dyno ${dyno.name} (stop requested): ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
  }

  let output = Buffer.concat(chunks).toString("utf8").replace(/\r\n/g, "\n");
  let exitCode: number | null = null;
  const at = output.lastIndexOf(EXIT_MARKER);
  if (at !== -1) {
    const code = Number.parseInt(output.slice(at + EXIT_MARKER.length), 10);
    exitCode = Number.isNaN(code) ? null : code;
    output = output.slice(0, at);
  }
  // No exit marker means the command was not seen to finish: timed out, or the
  // stream closed early. Either way do not leave it running.
  if (exitCode === null) await stop();
  return { dyno: dyno.name, exitCode, output, truncated, timedOut };
}

/** Speaks Heroku's rendezvous protocol: send the secret, skip the greeting, stream until close. */
export const attachRendezvous: Attach = (attachUrl, onData, signal) =>
  new Promise<void>((resolve, reject) => {
    const url = new URL(attachUrl);
    if (url.protocol !== "rendezvous:") {
      reject(new Error(`unexpected attach_url protocol: ${url.protocol}`));
      return;
    }
    const socket = tls.connect({ host: url.hostname, port: Number(url.port), servername: url.hostname });
    let greeted = false;
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => finish();
    signal.addEventListener("abort", onAbort);
    // No idle timeout: a task may be silent for as long as its own timeout allows,
    // and the caller's signal ends the wait. Keep-alive surfaces a dead peer.
    socket.setKeepAlive(true, 60_000);
    socket.on("secureConnect", () => socket.write(`${url.pathname.slice(1)}\r\n`));
    socket.on("data", (chunk: Buffer) => {
      if (!greeted) {
        greeted = true;
        const text = chunk.toString("latin1");
        if (text.startsWith("rendezvous\r\n")) chunk = chunk.subarray("rendezvous\r\n".length);
        if (chunk.length === 0) return;
      }
      onData(chunk);
    });
    socket.on("error", (e) => finish(e));
    socket.on("close", () => finish());
  });
