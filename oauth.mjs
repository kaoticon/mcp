import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import {
  OAuthError,
  OAuthErrorCode,
  UnauthorizedError,
  validateAuthorizationResponseIssuer,
} from "@modelcontextprotocol/client";
import envPaths from "env-paths";

const STATE_FILE_NAME = "credentials.json";
const CALLBACK_PATH = "/callback";
const DEFAULT_CONFIG_URL = new URL("./config.json", import.meta.url);

/**
 * Format an arbitrary log value safely for stderr diagnostics without ever writing to stdout.
 *
 * @param {unknown} value - Value to stringify.
 * @returns {string}
 */
function formatLogArg(value) {
  if (value instanceof Error) return value.message || value.name;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Create a stderr-only `SdkLogger` compatible with `@modelcontextprotocol/client`.
 * Never writes to `stdout` so MCP stdio framing remains strictly clean.
 *
 * @param {{
 *   stderr?: import("node:stream").Writable,
 *   debug?: boolean,
 * }} [options] - Logger sink and verbosity options.
 * @returns {{
 *   debug: (...args: unknown[]) => void,
 *   info: (...args: unknown[]) => void,
 *   warn: (...args: unknown[]) => void,
 *   error: (...args: unknown[]) => void,
 * }}
 */
export function createStderrLogger({ stderr = process.stderr, debug = false } = {}) {
  const writeLine = (level, args) => {
    const message = args.map(formatLogArg).join(" ");
    stderr.write(`[kaoticon-mcp]${level ? ` [${level}]` : ""} ${message}\n`);
  };
  return {
    debug: (...args) => {
      if (debug) writeLine("debug", args);
    },
    info: (...args) => {
      if (debug) writeLine("info", args);
    },
    warn: (...args) => writeLine("warn", args),
    error: (...args) => writeLine("error", args),
  };
}

/**
 * Determine whether `value` is a valid HTTPS URL with a non-root pathname,
 * as required by MCP SDK v2 for URL-based Client ID Metadata Documents (CIMD).
 *
 * @param {unknown} value - Candidate client metadata URL.
 * @returns {value is string}
 */
export function isValidClientMetadataUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.pathname !== "/";
  } catch {
    return false;
  }
}

/**
 * Escape HTML special characters before embedding dynamic values into callback pages.
 *
 * @param {string} value - Raw text.
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Build a minimal static HTML response page for the loopback OAuth callback.
 *
 * @param {{ title: string, heading: string, detail: string }} params - Page copy.
 * @returns {string}
 */
function renderCallbackHtml({ title, heading, detail }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 3rem auto; max-width: 34rem; padding: 0 1.25rem; color: #111827; background: #f9fafb; }
    main { background: #ffffff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 1.75rem; }
    h1 { font-size: 1.25rem; margin: 0 0 0.75rem; }
    p { margin: 0; line-height: 1.5; color: #374151; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(detail)}</p>
  </main>
</body>
</html>
`;
}

/**
 * Send a static HTML HTTP response on the loopback OAuth callback server.
 *
 * @param {import("node:http").ServerResponse} res - HTTP response stream.
 * @param {number} statusCode - HTTP status code.
 * @param {{ title: string, heading: string, detail: string }} page - Page content.
 * @returns {void}
 */
function sendCallbackHtml(res, statusCode, page) {
  const body = renderCallbackHtml(page);
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
    Connection: "close",
  });
  res.end(body);
}

/**
 * Launch the user's system browser cross-platform (`open` on macOS, `xdg-open` on Linux,
 * `cmd /c start` on Windows) and always print the URL to `stderr` for headless environments.
 *
 * @param {string} url - Authorization URL to open.
 * @param {{
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv,
 *   spawnImpl?: typeof spawn,
 *   stderr?: import("node:stream").Writable,
 * }} [options] - Execution hooks.
 * @returns {Promise<{ launched: boolean, reason?: string }>}
 */
/**
 * Validate that an OAuth authorization URL uses HTTP(S) without control characters.
 *
 * @param {string} rawUrl - Candidate browser launch URL.
 * @returns {string} Validated URL string.
 */
function validateBrowserLaunchUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl || /[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new Error("Invalid OAuth browser launch URL.");
  }
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported OAuth browser URL scheme: ${parsed.protocol}`);
  }
  return parsed.toString();
}

export async function openBrowser(
  url,
  {
    platform = process.platform,
    env = process.env,
    spawnImpl = spawn,
    stderr = process.stderr,
  } = {},
) {
  const safeUrl = validateBrowserLaunchUrl(url);
  stderr.write(
    `[kaoticon-mcp] Open this URL in your browser to sign in to Kaoticon:\n  ${safeUrl}\n`,
  );

  const headlessFlag = (env.KAOTICON_MCP_NO_BROWSER ?? "").trim().toLowerCase();
  if (
    headlessFlag === "1" ||
    headlessFlag === "true" ||
    env.CI === "1" ||
    env.CI === "true"
  ) {
    return { launched: false, reason: "headless_env" };
  }

  let command;
  let args;
  if (platform === "darwin") {
    command = "open";
    args = [safeUrl];
  } else if (platform === "win32") {
    const escapedPsUrl = safeUrl.replaceAll("'", "''");
    const script = `Start-Process -FilePath '${escapedPsUrl}'`;
    const encodedScript = Buffer.from(script, "utf16le").toString("base64");
    command = "powershell.exe";
    args = [
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-EncodedCommand",
      encodedScript,
    ];
  } else {
    command = "xdg-open";
    args = [safeUrl];
  }

  return await new Promise((resolve) => {
    let settled = false;
    const child = spawnImpl(command, args, {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      stderr.write(
        `[kaoticon-mcp] Unable to launch browser (${error.message}); open the URL above manually.\n`,
      );
      resolve({ launched: false, reason: error.message });
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve({ launched: true });
    });
  });
}

/**
 * Resolve the config state directory (`env-paths("kaoticon-mcp").config` by default).
 *
 * @param {string} [overrideDir] - Optional directory override for tests or `KAOTICON_MCP_STATE_DIR`.
 * @returns {string}
 */
export function resolveStateDir(overrideDir) {
  const trimmed = overrideDir?.trim();
  return trimmed || envPaths("kaoticon-mcp").config;
}

/**
 * Resolve the path to the credentials JSON file inside the state directory.
 *
 * @param {string} [overrideDir] - Optional state directory override.
 * @returns {string}
 */
export function resolveStateFilePath(overrideDir) {
  return path.join(resolveStateDir(overrideDir), STATE_FILE_NAME);
}

/**
 * Normalize an MCP server URL into a stable storage key (origin + non-trailing-slash path).
 *
 * @param {string} mcpUrl - Configured MCP server URL.
 * @returns {string}
 */
function normalizeServerKey(mcpUrl) {
  const parsed = new URL(mcpUrl);
  const cleanPath =
    parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Compare two issuer identifiers using RFC 8414 trailing-slash tolerance.
 *
 * @param {string} left - Stored or expected issuer.
 * @param {string} right - Requested issuer.
 * @returns {boolean}
 */
function issuersMatch(left, right) {
  return (
    left === right ||
    (left.endsWith("/") && left.slice(0, -1) === right) ||
    (right.endsWith("/") && right.slice(0, -1) === left)
  );
}

/**
 * Look up an issuer-keyed map entry by exact match first, then trailing-slash tolerance.
 *
 * @template T
 * @param {Record<string, T> | undefined} map - Stored map keyed by issuer string.
 * @param {string} issuer - Target issuer string.
 * @returns {T | undefined}
 */
function lookupByIssuer(map, issuer) {
  if (!map || typeof map !== "object") return undefined;
  if (Object.hasOwn(map, issuer)) return map[issuer];
  for (const [key, value] of Object.entries(map)) {
    if (issuersMatch(key, issuer)) return value;
  }
  return undefined;
}

/**
 * Validate `callbackTimeoutMs` from options or environment, rejecting invalid non-positive values.
 *
 * @param {number | undefined} optionTimeoutMs - Explicit timeout override.
 * @param {NodeJS.ProcessEnv} env - Process environment.
 * @returns {number}
 */
function resolveCallbackTimeoutMs(optionTimeoutMs, env) {
  if (optionTimeoutMs !== undefined) {
    if (!Number.isInteger(optionTimeoutMs) || optionTimeoutMs <= 0) {
      throw new Error(
        `Invalid callbackTimeoutMs "${optionTimeoutMs}": expected a positive integer.`,
      );
    }
    return optionTimeoutMs;
  }
  const rawEnv = env.KAOTICON_MCP_CALLBACK_TIMEOUT_MS?.trim();
  if (rawEnv) {
    const parsed = Number(rawEnv);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new Error(
        `Invalid KAOTICON_MCP_CALLBACK_TIMEOUT_MS "${rawEnv}": expected a positive integer.`,
      );
    }
    return parsed;
  }
  const fileConfig = JSON.parse(readFileSync(DEFAULT_CONFIG_URL, "utf8"));
  const fallback = Number(fileConfig.callbackTimeoutMs);
  if (!Number.isInteger(fallback) || fallback <= 0) {
    throw new Error("Missing positive integer callbackTimeoutMs in config.json.");
  }
  return fallback;
}

/**
 * Create a file-backed, stderr-logging `OAuthClientProvider` for `@kaoticon/mcp` using
 * MCP SDK v2 contracts (`clientMetadataUrl` CIMD with DCR fallback, `0o600` credential
 * storage preserving `issuer` stamps, and loopback `127.0.0.1` callback server).
 *
 * @param {{
 *   mcpUrl: string,
 *   clientMetadataUrl?: string,
 *   callbackHost: string,
 *   callbackPort: number,
 *   stateDir?: string,
 *   callbackTimeoutMs?: number,
 *   env?: NodeJS.ProcessEnv,
 *   stderr?: import("node:stream").Writable,
 *   logger?: ReturnType<typeof createStderrLogger>,
 *   openBrowserImpl?: (url: string) => Promise<unknown> | unknown,
 * }} options - OAuth provider options sourced from config and environment.
 * @returns {import("@modelcontextprotocol/client").OAuthClientProvider & {
 *   stateFilePath: string,
 *   attachTransport: (transport: { finishAuth: (params: URLSearchParams) => Promise<void> }) => void,
 *   ensureCallbackPort: () => Promise<number>,
 *   hasPendingCallback: () => boolean,
 *   consumePendingCallbackParams: () => URLSearchParams | undefined,
 *   close: () => Promise<void>,
 * }}
 */
export function createBridgeOAuthProvider(options) {
  if (!options || typeof options !== "object") {
    throw new Error("createBridgeOAuthProvider requires an options object.");
  }
  const {
    mcpUrl,
    clientMetadataUrl,
    callbackHost,
    callbackPort,
    stateDir,
    callbackTimeoutMs,
    env = process.env,
    stderr = process.stderr,
  } = options;

  let parsedMcpUrl;
  try {
    parsedMcpUrl = new URL(mcpUrl);
  } catch {
    throw new Error(`Invalid mcpUrl "${mcpUrl}": expected a valid http(s) URL.`);
  }
  if (parsedMcpUrl.protocol !== "http:" && parsedMcpUrl.protocol !== "https:") {
    throw new Error(`Invalid mcpUrl "${mcpUrl}": protocol must be http or https.`);
  }
  if (typeof callbackHost !== "string" || !callbackHost.trim()) {
    throw new Error("callbackHost must be a non-empty hostname or IP address.");
  }
  if (!Number.isInteger(callbackPort) || callbackPort < 0 || callbackPort > 65535) {
    throw new Error(
      `Invalid callbackPort "${callbackPort}": expected an integer between 0 and 65535.`,
    );
  }

  const effectiveTimeoutMs = resolveCallbackTimeoutMs(callbackTimeoutMs, env);
  const debugEnabled =
    env.KAOTICON_MCP_DEBUG === "1" || env.KAOTICON_MCP_DEBUG === "true";
  const logger =
    options.logger ?? createStderrLogger({ stderr, debug: debugEnabled });
  const browserLauncher =
    options.openBrowserImpl ?? ((url) => openBrowser(url, { env, stderr }));

  const resolvedDir = resolveStateDir(stateDir ?? env.KAOTICON_MCP_STATE_DIR);
  const stateFilePath = path.join(resolvedDir, STATE_FILE_NAME);
  const serverKey = normalizeServerKey(parsedMcpUrl.toString());

  let activePort = callbackPort;
  let pendingState;
  let pendingCallbackParams;
  let attachedTransport;
  let activeServer;
  let abortActiveWait;
  let reservedServer;
  let writeChain = Promise.resolve();

  const validClientMetadataUrl = isValidClientMetadataUrl(clientMetadataUrl)
    ? clientMetadataUrl
    : undefined;
  if (clientMetadataUrl && !validClientMetadataUrl) {
    logger.warn(
      `Ignoring non-HTTPS or root-path clientMetadataUrl "${clientMetadataUrl}"; falling back to Dynamic Client Registration.`,
    );
  }

  /**
   * Read the entire persisted state file, returning an empty store when absent.
   *
   * @returns {Promise<{ version: 1, servers: Record<string, Record<string, any>> }>}
   */
  async function readRootState() {
    let raw;
    try {
      raw = await fs.readFile(stateFilePath, "utf8");
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return { version: 1, servers: {} };
      }
      throw error;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.servers !== "object") {
      throw new Error(`Corrupt OAuth state file at ${stateFilePath}`);
    }
    return {
      version: 1,
      servers: { ...parsed.servers },
    };
  }

  /**
   * Persist the updated state root atomically via temp file + rename with `0o700` dir
   * and `0o600` file permissions.
   *
   * @param {(serverState: Record<string, any>) => Record<string, any>} mutator - State updater.
   * @returns {Promise<void>}
   */
  function updateServerState(mutator) {
    const operation = writeChain.then(async () => {
      const root = await readRootState();
      const current = root.servers[serverKey] ? { ...root.servers[serverKey] } : {};
      root.servers[serverKey] = mutator(current);
      await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 });
      await fs.chmod(resolvedDir, 0o700);
      const tmpPath = `${stateFilePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      const payload = `${JSON.stringify(root, null, 2)}\n`;
      await fs.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      await fs.chmod(tmpPath, 0o600);
      await fs.rename(tmpPath, stateFilePath);
      await fs.chmod(stateFilePath, 0o600);
    });
    writeChain = operation.catch(() => {});
    return operation;
  }

  /**
   * Read the persisted state slice for this provider's configured `mcpUrl`.
   *
   * @returns {Promise<Record<string, any>>}
   */
  async function readServerState() {
    const root = await readRootState();
    return root.servers[serverKey] ?? {};
  }

  /**
   * Close an HTTP server cleanly, forcing keep-alive sockets closed so Node exits promptly.
   *
   * @param {import("node:http").Server | undefined} server - HTTP server instance.
   * @returns {Promise<void>}
   */
  async function closeHttpServer(server) {
    if (!server) return;
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  /**
   * Bind a loopback HTTP server to `callbackHost:port`, falling back to ephemeral port `0`
   * when `EADDRINUSE` occurs on a non-zero port.
   *
   * @param {import("node:http").Server} server - Unbound HTTP server.
   * @param {number} port - Desired TCP port (`0` for OS-assigned ephemeral port).
   * @returns {Promise<number>} Actual bound port.
   */
  async function listenLoopback(server, port) {
    const tryListen = (targetPort) =>
      new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          const address = server.address();
          if (!address || typeof address === "string") {
            reject(new Error("Loopback OAuth server did not bind a TCP port."));
            return;
          }
          resolve(address.port);
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(targetPort, callbackHost);
      });

    try {
      return await tryListen(port);
    } catch (error) {
      if (
        port !== 0 &&
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "EADDRINUSE"
      ) {
        logger.warn(
          `Callback port ${port} on ${callbackHost} is already in use; falling back to an ephemeral loopback port.`,
        );
        return await tryListen(0);
      }
      throw error;
    }
  }

  /** @type {ReturnType<typeof createBridgeOAuthProvider>} */
  const provider = {
    stateFilePath,
    sdkLogger: logger,
    ...(validClientMetadataUrl ? { clientMetadataUrl: validClientMetadataUrl } : {}),

    get redirectUrl() {
      return `http://${callbackHost}:${activePort}${CALLBACK_PATH}`;
    },

    get clientMetadata() {
      return {
        client_name: "Kaoticon MCP Bridge",
        redirect_uris: [this.redirectUrl],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      };
    },

    attachTransport(transport) {
      attachedTransport = transport;
    },

    hasPendingCallback() {
      return pendingCallbackParams !== undefined;
    },

    consumePendingCallbackParams() {
      const params = pendingCallbackParams;
      pendingCallbackParams = undefined;
      return params;
    },

    async ensureCallbackPort() {
      if (activePort !== 0) return activePort;
      if (!reservedServer) {
        reservedServer = http.createServer();
        activePort = await listenLoopback(reservedServer, 0);
      }
      return activePort;
    },

    async state() {
      pendingState = crypto.randomBytes(24).toString("base64url");
      return pendingState;
    },

    async tokens(ctx) {
      const serverState = await readServerState();
      const map = serverState.tokensByIssuer;
      if (!map || typeof map !== "object") return undefined;
      if (ctx?.issuer) {
        return lookupByIssuer(map, ctx.issuer);
      }
      if (serverState.lastIssuer && Object.hasOwn(map, serverState.lastIssuer)) {
        return map[serverState.lastIssuer];
      }
      const values = Object.values(map);
      return values.length > 0 ? values[values.length - 1] : undefined;
    },

    async saveTokens(tokens, ctx) {
      await updateServerState((serverState) => {
        const issuer =
          tokens.issuer ?? ctx?.issuer ?? serverState.authorizationServerUrl;
        const entry = issuer ? { ...tokens, issuer } : { ...tokens };
        const key = issuer ?? "__default__";
        const tokensByIssuer = { ...(serverState.tokensByIssuer ?? {}) };
        tokensByIssuer[key] = entry;
        return {
          ...serverState,
          lastIssuer: key,
          tokensByIssuer,
        };
      });
    },

    async clientInformation(ctx) {
      const serverState = await readServerState();
      const map = serverState.clientsByIssuer;
      if (!map || typeof map !== "object") return undefined;
      if (ctx?.issuer) {
        return lookupByIssuer(map, ctx.issuer);
      }
      if (serverState.lastIssuer && Object.hasOwn(map, serverState.lastIssuer)) {
        return map[serverState.lastIssuer];
      }
      const values = Object.values(map);
      return values.length > 0 ? values[values.length - 1] : undefined;
    },

    async saveClientInformation(clientInfo, ctx) {
      await updateServerState((serverState) => {
        const issuer =
          clientInfo.issuer ?? ctx?.issuer ?? serverState.authorizationServerUrl;
        const entry = issuer ? { ...clientInfo, issuer } : { ...clientInfo };
        const key = issuer ?? "__default__";
        const clientsByIssuer = { ...(serverState.clientsByIssuer ?? {}) };
        clientsByIssuer[key] = entry;
        return {
          ...serverState,
          clientsByIssuer,
        };
      });
    },

    async saveCodeVerifier(codeVerifier) {
      await updateServerState((serverState) => ({
        ...serverState,
        codeVerifier,
      }));
    },

    async codeVerifier() {
      const serverState = await readServerState();
      if (typeof serverState.codeVerifier !== "string" || !serverState.codeVerifier) {
        throw new Error("Missing saved PKCE code_verifier for OAuth token exchange.");
      }
      return serverState.codeVerifier;
    },

    async saveDiscoveryState(state) {
      await updateServerState((serverState) => ({
        ...serverState,
        discoveryState: state,
      }));
    },

    async discoveryState() {
      const serverState = await readServerState();
      return serverState.discoveryState;
    },

    async saveAuthorizationServerUrl(authorizationServerUrl) {
      await updateServerState((serverState) => ({
        ...serverState,
        authorizationServerUrl,
      }));
    },

    async authorizationServerUrl() {
      const serverState = await readServerState();
      return serverState.authorizationServerUrl;
    },

    async saveResourceUrl(resourceUrl) {
      await updateServerState((serverState) => ({
        ...serverState,
        resourceUrl,
      }));
    },

    async resourceUrl() {
      const serverState = await readServerState();
      return serverState.resourceUrl;
    },

    async invalidateCredentials(scope) {
      await updateServerState((serverState) => {
        if (scope === "all") return {};
        const next = { ...serverState };
        if (scope === "client") {
          delete next.clientsByIssuer;
        } else if (scope === "tokens") {
          delete next.tokensByIssuer;
          delete next.lastIssuer;
        } else if (scope === "verifier") {
          delete next.codeVerifier;
        } else if (scope === "discovery") {
          delete next.discoveryState;
          delete next.authorizationServerUrl;
          delete next.resourceUrl;
        }
        return next;
      });
    },

    async redirectToAuthorization(authorizationUrl) {
      if (activeServer) {
        throw new Error("An OAuth browser authorization flow is already in progress.");
      }
      pendingCallbackParams = undefined;
      const expectedState =
        authorizationUrl.searchParams.get("state") ?? pendingState ?? undefined;

      const server = reservedServer ?? http.createServer();
      const wasReserved = reservedServer !== undefined;
      reservedServer = undefined;
      activeServer = server;

      if (!wasReserved) {
        const boundPort = await listenLoopback(server, activePort);
        if (boundPort !== activePort) {
          activePort = boundPort;
          if (authorizationUrl.searchParams.has("redirect_uri")) {
            authorizationUrl.searchParams.set("redirect_uri", provider.redirectUrl);
          }
        }
      }

      const callbackOutcomePromise = new Promise((resolve) => {
        let settled = false;
        const finish = (err, params) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutHandle);
          abortActiveWait = undefined;
          activeServer = undefined;
          if (err) resolve({ error: err });
          else resolve({ params });
        };

        const timeoutHandle = setTimeout(() => {
          void closeHttpServer(server);
          finish(
            new Error(
              `Timed out after ${Math.round(effectiveTimeoutMs / 1000)}s waiting for Kaoticon OAuth callback.`,
            ),
          );
        }, effectiveTimeoutMs);
        timeoutHandle.unref?.();

        abortActiveWait = (reason) => {
          void closeHttpServer(server);
          finish(
            reason instanceof Error
              ? reason
              : new Error(String(reason || "OAuth authorization cancelled")),
          );
        };

        server.on("request", (req, res) => {
          if (req.method !== "GET") {
            sendCallbackHtml(res, 405, {
              title: "Method not allowed",
              heading: "Method not allowed",
              detail: "Return to your coding agent and retry authorization.",
            });
            return;
          }

          let requestUrl;
          try {
            requestUrl = new URL(req.url || "/", provider.redirectUrl);
          } catch {
            sendCallbackHtml(res, 400, {
              title: "Kaoticon authorization failed",
              heading: "Invalid callback request",
              detail: "The OAuth callback URL could not be parsed. Close this tab and retry.",
            });
            return;
          }
          if (requestUrl.pathname !== CALLBACK_PATH) {
            res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
            res.end("Not found");
            return;
          }

          const callbackState = requestUrl.searchParams.get("state");
          if (!expectedState || callbackState !== expectedState) {
            sendCallbackHtml(res, 400, {
              title: "Kaoticon authorization failed",
              heading: "Authorization state mismatch",
              detail: "The callback state parameter did not match this login session. Close this tab and retry.",
            });
            void closeHttpServer(server);
            finish(new Error("OAuth callback state mismatch."));
            return;
          }

          const errorCode = requestUrl.searchParams.get("error");
          if (errorCode) {
            const errorDescription =
              requestUrl.searchParams.get("error_description") ?? errorCode;
            sendCallbackHtml(res, 400, {
              title: "Kaoticon authorization denied",
              heading: "Authorization was not completed",
              detail: `${errorDescription}. Close this tab and return to your coding agent.`,
            });
            void closeHttpServer(server);
            finish(null, requestUrl.searchParams);
            return;
          }

          const code = requestUrl.searchParams.get("code");
          if (!code) {
            sendCallbackHtml(res, 400, {
              title: "Kaoticon authorization failed",
              heading: "Missing authorization code",
              detail: "The callback did not include an authorization code. Close this tab and retry.",
            });
            void closeHttpServer(server);
            finish(new Error("OAuth callback missing authorization code."));
            return;
          }

          sendCallbackHtml(res, 200, {
            title: "Kaoticon MCP connected",
            heading: "Authorization complete",
            detail: "Close this tab and return to your coding agent.",
          });
          void closeHttpServer(server);
          finish(null, requestUrl.searchParams);
        });
      });

      try {
        await browserLauncher(authorizationUrl.toString());
      } catch (error) {
        logger.warn(
          `Could not open browser (${formatLogArg(error)}); open the printed URL manually.`,
        );
      }

      const callbackOutcome = await callbackOutcomePromise;
      if (callbackOutcome.error) {
        throw callbackOutcome.error;
      }
      const callbackParams = callbackOutcome.params;

      if (attachedTransport) {
        await attachedTransport.finishAuth(callbackParams);
        pendingCallbackParams = undefined;
        return;
      }

      if (callbackParams.has("error")) {
        const storedState = await provider.discoveryState?.();
        const metadata = storedState?.authorizationServerMetadata;
        if (metadata) {
          validateAuthorizationResponseIssuer({
            iss: callbackParams.get("iss") ?? undefined,
            expectedIssuer: metadata.issuer,
            issParameterSupported:
              metadata.authorization_response_iss_parameter_supported === true,
          });
        }
        const code = callbackParams.get("error") || OAuthErrorCode.AccessDenied;
        const description = callbackParams.get("error_description") ?? code;
        throw new OAuthError(
          code,
          description,
          callbackParams.get("error_uri") ?? undefined,
        );
      }

      pendingCallbackParams = callbackParams;
    },

    async close() {
      abortActiveWait?.(new Error("OAuth bridge provider closed."));
      await closeHttpServer(activeServer);
      activeServer = undefined;
      await closeHttpServer(reservedServer);
      reservedServer = undefined;
    },
  };

  return provider;
}

export { UnauthorizedError };
