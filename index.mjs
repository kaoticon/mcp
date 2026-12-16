#!/usr/bin/env node

import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  Client,
  PROTOCOL_VERSION_META_KEY,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { createBridgeOAuthProvider, createStderrLogger } from "./oauth.mjs";

const DEFAULT_CONFIG_URL = new URL("./config.json", import.meta.url);
const DEFAULT_PACKAGE_URL = new URL("./package.json", import.meta.url);
const ENVELOPE_META_KEYS = [
  PROTOCOL_VERSION_META_KEY,
  CLIENT_INFO_META_KEY,
  CLIENT_CAPABILITIES_META_KEY,
];

/**
 * Read package metadata (`name`, `version`, `homepage`) from `package.json`.
 *
 * @param {URL | string} [packagePath] - Optional override path to `package.json`.
 * @returns {{ name: string, version: string, homepage: string }}
 */
export function readPackageMetadata(packagePath = DEFAULT_PACKAGE_URL) {
  const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
  if (!pkg?.name || !pkg?.version) {
    throw new Error("Invalid package.json: missing name or version.");
  }
  return {
    name: String(pkg.name),
    version: String(pkg.version),
    homepage: String(pkg.homepage || ""),
  };
}

/**
 * Validate and normalize an HTTP/HTTPS URL string.
 *
 * @param {unknown} rawUrl - Candidate URL string.
 * @param {string} label - Label used in error messages.
 * @returns {string}
 */
function parseHttpUrl(rawUrl, label) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error(`Missing required ${label}.`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid ${label} "${rawUrl}": expected a valid URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid ${label} "${rawUrl}": protocol must be http or https.`,
    );
  }
  return parsed.toString();
}

/**
 * Validate a TCP port integer (`0..65535`, where `0` selects an ephemeral loopback port).
 *
 * @param {unknown} rawPort - Candidate port number or string.
 * @param {string} label - Label used in error messages.
 * @returns {number}
 */
function parsePort(rawPort, label) {
  const normalized =
    typeof rawPort === "string" ? rawPort.trim() : rawPort;
  if (
    normalized === "" ||
    normalized === null ||
    normalized === undefined
  ) {
    throw new Error(`Missing required ${label}.`);
  }
  const num = Number(normalized);
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new Error(
      `Invalid ${label} "${rawPort}": expected an integer between 0 and 65535.`,
    );
  }
  return num;
}

/**
 * Load bridge configuration from `config.json` and apply validated environment overrides
 * (`KAOTICON_API_KEY`, `KAOTICON_MCP_URL`, `KAOTICON_MCP_CLIENT_METADATA_URL`,
 * `KAOTICON_MCP_CALLBACK_PORT`, `KAOTICON_MCP_STATE_DIR`, `KAOTICON_MCP_DEBUG`).
 *
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   configPath?: URL | string,
 *   packagePath?: URL | string,
 * }} [options] - Optional environment and file overrides.
 * @returns {{
 *   version: string,
 *   homepage: string,
 *   mcpUrl: string,
 *   clientMetadataUrl: string | undefined,
 *   callbackHost: string,
 *   callbackPort: number,
 *   callbackTimeoutMs: number,
 *   apiKey: string | undefined,
 *   authMode: "api-key" | "oauth",
 *   stateDir: string | undefined,
 *   debug: boolean,
 * }}
 */
export function loadBridgeConfig({
  env = process.env,
  configPath = DEFAULT_CONFIG_URL,
  packagePath = DEFAULT_PACKAGE_URL,
} = {}) {
  const pkg = readPackageMetadata(packagePath);
  const fileConfig = JSON.parse(readFileSync(configPath, "utf8"));

  const mcpUrl = parseHttpUrl(
    env.KAOTICON_MCP_URL?.trim() || fileConfig.mcpUrl,
    "mcpUrl",
  );

  let rawClientMetadataUrl;
  if (Object.hasOwn(env, "KAOTICON_MCP_CLIENT_METADATA_URL")) {
    rawClientMetadataUrl = env.KAOTICON_MCP_CLIENT_METADATA_URL?.trim() || "";
  } else {
    rawClientMetadataUrl = String(fileConfig.clientMetadataUrl ?? "").trim();
  }
  const clientMetadataUrl = rawClientMetadataUrl
    ? parseHttpUrl(rawClientMetadataUrl, "clientMetadataUrl")
    : undefined;

  const callbackHost = String(fileConfig.callbackHost ?? "").trim();
  if (!callbackHost) {
    throw new Error("Missing callbackHost in config.json.");
  }

  const rawPortOverride = env.KAOTICON_MCP_CALLBACK_PORT;
  const callbackPort =
    rawPortOverride !== undefined && rawPortOverride.trim() !== ""
      ? parsePort(rawPortOverride, "KAOTICON_MCP_CALLBACK_PORT")
      : parsePort(fileConfig.callbackPort, "callbackPort");

  const rawTimeoutOverride = env.KAOTICON_MCP_CALLBACK_TIMEOUT_MS?.trim();
  const callbackTimeoutMs = rawTimeoutOverride
    ? Number(rawTimeoutOverride)
    : Number(fileConfig.callbackTimeoutMs);
  if (!Number.isInteger(callbackTimeoutMs) || callbackTimeoutMs <= 0) {
    throw new Error(
      `Invalid callbackTimeoutMs "${rawTimeoutOverride || fileConfig.callbackTimeoutMs}": expected a positive integer.`,
    );
  }

  const apiKey = env.KAOTICON_API_KEY?.trim() || undefined;
  const stateDir = env.KAOTICON_MCP_STATE_DIR?.trim() || undefined;
  const debugFlag = (env.KAOTICON_MCP_DEBUG ?? "").trim().toLowerCase();
  const debug = debugFlag === "1" || debugFlag === "true";

  return {
    version: pkg.version,
    homepage: pkg.homepage,
    mcpUrl,
    clientMetadataUrl,
    callbackHost,
    callbackPort,
    callbackTimeoutMs,
    apiKey,
    authMode: apiKey ? "api-key" : "oauth",
    stateDir,
    debug,
  };
}

/**
 * Format setup configuration snippets for all supported MCP coding agents and connectors.
 *
 * @param {{ mcpUrl: string, homepage: string, version: string }} config - Loaded bridge config.
 * @returns {string}
 */
export function formatSetupHelp(config) {
  const docsUrl = config.homepage || config.mcpUrl;
  return [
    `Kaoticon MCP Bridge v${config.version} — Setup Snippets`,
    `Docs & AI agents guide: ${docsUrl}`,
    `Endpoint: ${config.mcpUrl}`,
    "",
    "1. Claude Code (OAuth with Passkey sign-in, recommended):",
    "   claude mcp add kaoticon -- npx -y @kaoticon/mcp@latest",
    "",
    "   Or with an organization API key (CI / headless):",
    "   claude mcp add kaoticon -e KAOTICON_API_KEY=lnt_YOUR_ORG_API_KEY -- npx -y @kaoticon/mcp@latest",
    "",
    "2. Cursor (~/.cursor/mcp.json or .cursor/mcp.json):",
    JSON.stringify(
      {
        mcpServers: {
          kaoticon: {
            command: "npx",
            args: ["-y", "@kaoticon/mcp@latest"],
          },
        },
      },
      null,
      2,
    ),
    "",
    "3. VS Code (.vscode/mcp.json):",
    JSON.stringify(
      {
        servers: {
          kaoticon: {
            type: "stdio",
            command: "npx",
            args: ["-y", "@kaoticon/mcp@latest"],
          },
        },
      },
      null,
      2,
    ),
    "",
    "4. Claude Desktop (claude_desktop_config.json):",
    JSON.stringify(
      {
        mcpServers: {
          kaoticon: {
            command: "npx",
            args: ["-y", "@kaoticon/mcp@latest"],
          },
        },
      },
      null,
      2,
    ),
    "",
    "5. Codex CLI (~/.codex/config.toml):",
    "   [mcp_servers.kaoticon]",
    '   command = "npx"',
    '   args = ["-y", "@kaoticon/mcp@latest"]',
    "",
    "6. Claude.ai & ChatGPT Connectors (direct Streamable HTTP + OAuth):",
    `   Server URL: ${config.mcpUrl}`,
    "",
    "Optional environment overrides:",
    "  KAOTICON_API_KEY                  Use organization API key instead of OAuth",
    "  KAOTICON_MCP_URL                  Override remote MCP endpoint URL",
    "  KAOTICON_MCP_CLIENT_METADATA_URL  Override (or set empty for DCR) OAuth client metadata URL",
    "  KAOTICON_MCP_CALLBACK_PORT        Override loopback OAuth callback port",
    "",
  ].join("\n");
}

/**
 * Format CLI usage help text.
 *
 * @param {{ version: string, mcpUrl: string }} config - Loaded bridge config.
 * @returns {string}
 */
export function formatHelp(config) {
  return [
    `kaoticon-mcp v${config.version}`,
    "",
    `Stdio MCP bridge forwarding requests to ${config.mcpUrl}.`,
    "",
    "Usage:",
    "  kaoticon-mcp                Start the MCP stdio bridge",
    "  kaoticon-mcp --setup-help   Print client setup snippets and exit",
    "  kaoticon-mcp --version      Print package version and exit",
    "  kaoticon-mcp --help         Print this help message and exit",
    "",
    "Environment:",
    "  KAOTICON_API_KEY                  Authenticate with Bearer API key instead of OAuth",
    "  KAOTICON_MCP_URL                  Override MCP endpoint URL",
    "  KAOTICON_MCP_CLIENT_METADATA_URL  Override OAuth Client ID Metadata Document URL",
    "  KAOTICON_MCP_CALLBACK_PORT        Override loopback OAuth callback port",
    "  KAOTICON_MCP_NO_BROWSER=1         Do not spawn a browser; print OAuth URL to stderr",
    "  KAOTICON_MCP_DEBUG=1              Emit debug diagnostics to stderr",
    "",
  ].join("\n");
}

/**
 * Strip protocol-era `_meta` envelope keys from forwarded request params so the
 * upstream `Client` attaches only the keys appropriate for its negotiated era.
 *
 * @param {Record<string, any> | undefined} params - Incoming JSON-RPC request params.
 * @returns {Record<string, any> | undefined}
 */
function stripEnvelopeMeta(params) {
  if (!params || typeof params !== "object") return params;
  if (!params._meta || typeof params._meta !== "object") return params;
  const cleanedMeta = { ...params._meta };
  let removed = false;
  for (const key of ENVELOPE_META_KEYS) {
    if (Object.hasOwn(cleanedMeta, key)) {
      delete cleanedMeta[key];
      removed = true;
    }
  }
  if (!removed) return params;
  const nextParams = { ...params };
  if (Object.keys(cleanedMeta).length === 0) {
    delete nextParams._meta;
  } else {
    nextParams._meta = cleanedMeta;
  }
  return nextParams;
}

/**
 * Derive proxy server capabilities matching the upstream server's advertised capabilities.
 *
 * @param {import("@modelcontextprotocol/client").ServerCapabilities | undefined} upstreamCaps - Upstream capabilities.
 * @returns {Record<string, Record<string, unknown>>}
 */
function buildProxyCapabilities(upstreamCaps) {
  const capabilities = {};
  if (upstreamCaps?.tools) capabilities.tools = {};
  if (upstreamCaps?.resources) capabilities.resources = {};
  if (upstreamCaps?.prompts) capabilities.prompts = {};
  if (upstreamCaps?.completions) capabilities.completions = {};
  return capabilities;
}

/**
 * Determine whether an error represents an OAuth `UnauthorizedError` (including errors
 * tagged by SDK v2's auth seam).
 *
 * @param {unknown} error - Thrown error value.
 * @returns {boolean}
 */
function isUnauthorizedError(error) {
  return (
    UnauthorizedError.isInstance(error) ||
    (error instanceof Error && error.name === "UnauthorizedError")
  );
}

/**
 * Create the upstream `@modelcontextprotocol/client` connection manager with API-key or
 * OAuth authentication, transparent OAuth callback completion, and `User-Agent` header.
 *
 * @param {{
 *   config: ReturnType<typeof loadBridgeConfig>,
 *   env?: NodeJS.ProcessEnv,
 *   stderr?: import("node:stream").Writable,
 *   logger?: ReturnType<typeof createStderrLogger>,
 *   openBrowserImpl?: (url: string) => Promise<unknown> | unknown,
 *   callbackTimeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} options - Bridge upstream dependencies.
 */
export function createUpstreamBridge({
  config,
  env = process.env,
  stderr = process.stderr,
  logger = createStderrLogger({ stderr, debug: config.debug }),
  openBrowserImpl,
  callbackTimeoutMs,
  fetchImpl,
}) {
  const oauthProvider =
    config.authMode === "oauth"
      ? createBridgeOAuthProvider({
          mcpUrl: config.mcpUrl,
          clientMetadataUrl: config.clientMetadataUrl,
          callbackHost: config.callbackHost,
          callbackPort: config.callbackPort,
          stateDir: config.stateDir,
          callbackTimeoutMs: callbackTimeoutMs ?? config.callbackTimeoutMs,
          env,
          stderr,
          logger,
          openBrowserImpl,
        })
      : undefined;

  const authProvider =
    config.authMode === "api-key"
      ? { token: async () => config.apiKey }
      : oauthProvider;

  const endpointUrl = new URL(config.mcpUrl);
  const requestInit = {
    headers: {
      "User-Agent": `kaoticon-mcp/${config.version}`,
    },
  };

  let activeClient;
  let activeTransport;
  let connectedState;
  let connectPromise;
  let reauthPromise;
  let closed = false;
  let bannerWritten = false;

  /**
   * Construct a fresh `Client` and `StreamableHTTPClientTransport` pair.
   *
   * @returns {{ client: Client, transport: StreamableHTTPClientTransport }}
   */
  function createClientPair() {
    const transport = new StreamableHTTPClientTransport(endpointUrl, {
      authProvider,
      requestInit,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
    if (oauthProvider) {
      oauthProvider.attachTransport(transport);
    }
    const client = new Client(
      { name: "kaoticon-mcp", version: config.version },
      {
        logger,
        versionNegotiation: { mode: "auto" },
      },
    );
    return { client, transport };
  }

  /**
   * Connect to the upstream Kaoticon MCP server, completing an interactive OAuth loopback
   * redirect once when required before reconnecting with the exchanged access token.
   *
   * @returns {Promise<{
   *   client: Client,
   *   transport: StreamableHTTPClientTransport,
   *   capabilities: Record<string, any>,
   *   instructions: string | undefined,
   * }>}
   */
  async function connectOnce() {
    if (closed) {
      throw new Error("Kaoticon MCP bridge is closed.");
    }
    const tokenBeforeConnect = oauthProvider
      ? (await oauthProvider.tokens())?.access_token
      : undefined;
    if (oauthProvider && config.callbackPort === 0 && !tokenBeforeConnect) {
      await oauthProvider.ensureCallbackPort();
    }

    let pair = createClientPair();
    try {
      await pair.client.connect(pair.transport);
    } catch (error) {
      if (!oauthProvider || !isUnauthorizedError(error)) {
        await pair.client.close().catch(() => {});
        throw error;
      }
      const pendingParams = oauthProvider.consumePendingCallbackParams();
      if (pendingParams) {
        await pair.transport.finishAuth(pendingParams);
      }
      const tokens = await oauthProvider.tokens();
      if (!tokens?.access_token || tokens.access_token === tokenBeforeConnect) {
        await pair.client.close().catch(() => {});
        throw error;
      }
      await pair.client.close().catch(() => {});
      pair = createClientPair();
      await pair.client.connect(pair.transport);
    }

    if (closed) {
      await pair.client.close().catch(() => {});
      throw new Error("Kaoticon MCP bridge closed during startup.");
    }

    activeClient = pair.client;
    activeTransport = pair.transport;
    connectedState = {
      client: pair.client,
      transport: pair.transport,
      capabilities: pair.client.getServerCapabilities() ?? {},
      instructions: pair.client.getInstructions(),
    };

    if (!bannerWritten) {
      bannerWritten = true;
      stderr.write(
        `kaoticon-mcp v${config.version} connected to ${config.mcpUrl} (${config.authMode} mode)\n`,
      );
    }

    return connectedState;
  }

  return {
    oauthProvider,

    async ensureConnected() {
      if (connectedState) return connectedState;
      if (!connectPromise) {
        connectPromise = connectOnce().catch((error) => {
          connectPromise = undefined;
          throw error;
        });
      }
      return connectPromise;
    },

    /**
     * Forward an MCP request to the upstream `Client`, handling mid-session OAuth re-auth
     * if a token revocation or scope step-up triggers `UnauthorizedError`.
     *
     * @param {string} method - MCP request method name.
     * @param {Record<string, any> | undefined} rawParams - Incoming request params.
     * @returns {Promise<any>}
     */
    async forwardRequest(method, rawParams) {
      if (reauthPromise) {
        await reauthPromise;
      }
      const state = await this.ensureConnected();
      const params = stripEnvelopeMeta(rawParams);
      const payload = params === undefined ? { method } : { method, params };
      const tokenBeforeRequest = oauthProvider
        ? (await oauthProvider.tokens())?.access_token
        : undefined;
      try {
        return await state.client.request(payload);
      } catch (error) {
        if (!oauthProvider || !isUnauthorizedError(error)) {
          throw error;
        }
        if (!reauthPromise) {
          reauthPromise = (async () => {
            const pendingParams = oauthProvider.consumePendingCallbackParams();
            if (pendingParams) {
              await state.transport.finishAuth(pendingParams);
            }
            const refreshed = await oauthProvider.tokens();
            if (!refreshed?.access_token || refreshed.access_token === tokenBeforeRequest) {
              throw error;
            }
          })().finally(() => {
            reauthPromise = undefined;
          });
        }
        await reauthPromise;
        return await state.client.request(payload);
      }
    },

    async close() {
      if (closed) return;
      closed = true;
      await oauthProvider?.close().catch(() => {});
      await activeClient?.close().catch(() => {});
      await activeTransport?.close().catch(() => {});
      activeClient = undefined;
      activeTransport = undefined;
      connectedState = undefined;
    },
  };
}

/**
 * Register pass-through handlers on the local stdio `Server` for every capability
 * advertised by the upstream Kaoticon MCP server.
 *
 * @param {Server} server - Local stdio `Server` instance.
 * @param {ReturnType<typeof createUpstreamBridge>} upstream - Connected upstream bridge.
 * @param {Record<string, any>} capabilities - Upstream server capabilities.
 * @returns {void}
 */
function registerProxyHandlers(server, upstream, capabilities) {
  if (capabilities.tools) {
    server.setRequestHandler("tools/list", (request) =>
      upstream.forwardRequest("tools/list", request.params),
    );
    server.setRequestHandler("tools/call", (request) =>
      upstream.forwardRequest("tools/call", request.params),
    );
  }
  if (capabilities.resources) {
    server.setRequestHandler("resources/list", (request) =>
      upstream.forwardRequest("resources/list", request.params),
    );
    server.setRequestHandler("resources/templates/list", (request) =>
      upstream.forwardRequest("resources/templates/list", request.params),
    );
    server.setRequestHandler("resources/read", (request) =>
      upstream.forwardRequest("resources/read", request.params),
    );
  }
  if (capabilities.prompts) {
    server.setRequestHandler("prompts/list", (request) =>
      upstream.forwardRequest("prompts/list", request.params),
    );
    server.setRequestHandler("prompts/get", (request) =>
      upstream.forwardRequest("prompts/get", request.params),
    );
  }
  if (capabilities.completions) {
    server.setRequestHandler("completion/complete", (request) =>
      upstream.forwardRequest("completion/complete", request.params),
    );
  }
}

/**
 * Start the Kaoticon MCP stdio bridge server and connect upstream.
 *
 * @param {{
 *   config?: ReturnType<typeof loadBridgeConfig>,
 *   env?: NodeJS.ProcessEnv,
 *   stdin?: import("node:stream").Readable,
 *   stdout?: import("node:stream").Writable,
 *   stderr?: import("node:stream").Writable,
 *   transport?: import("@modelcontextprotocol/server").Transport,
 *   openBrowserImpl?: (url: string) => Promise<unknown> | unknown,
 *   callbackTimeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} [options] - Bridge runtime options.
 * @returns {{
 *   config: ReturnType<typeof loadBridgeConfig>,
 *   upstream: ReturnType<typeof createUpstreamBridge>,
 *   ready: Promise<void>,
 *   close: () => Promise<void>,
 * }}
 */
export function startBridge(options = {}) {
  const env = options.env ?? process.env;
  const stderr = options.stderr ?? process.stderr;
  const config = options.config ?? loadBridgeConfig({ env });
  const logger = createStderrLogger({ stderr, debug: config.debug });

  const upstream = createUpstreamBridge({
    config,
    env,
    stderr,
    logger,
    openBrowserImpl: options.openBrowserImpl,
    callbackTimeoutMs: options.callbackTimeoutMs,
    fetchImpl: options.fetchImpl,
  });

  const wire =
    options.transport ??
    new StdioServerTransport(
      options.stdin ?? process.stdin,
      options.stdout ?? process.stdout,
    );

  const originalWireClose = wire.close.bind(wire);
  let closed = false;
  let stdioHandle;

  const closeAll = async () => {
    if (closed) return;
    closed = true;
    await upstream.close();
    if (stdioHandle) {
      await stdioHandle.close().catch(() => {});
    } else {
      await originalWireClose().catch(() => {});
    }
  };

  wire.close = async () => {
    try {
      await originalWireClose();
    } finally {
      if (!closed) {
        closed = true;
        await upstream.close();
      }
    }
  };

  const initialConnect = upstream.ensureConnected();
  initialConnect.catch(() => {});

  stdioHandle = serveStdio(
    async () => {
      const connected = await upstream.ensureConnected();
      const server = new Server(
        { name: "kaoticon-mcp", version: config.version },
        {
          capabilities: buildProxyCapabilities(connected.capabilities),
          ...(connected.instructions ? { instructions: connected.instructions } : {}),
        },
      );
      registerProxyHandlers(server, upstream, connected.capabilities);
      return server;
    },
    {
      transport: wire,
      onerror: (error) => {
        logger.error(error);
      },
    },
  );

  return {
    config,
    upstream,
    ready: initialConnect.then(() => undefined),
    close: closeAll,
  };
}

/**
 * CLI entrypoint for `kaoticon-mcp`. Handles `--setup-help`, `--version`, and `--help`
 * before starting the stdio MCP bridge with strict stdout cleanliness.
 *
 * @param {string[]} [argv] - CLI argument vector (excluding `node` and script path).
 * @returns {Promise<number>} Process exit code when handled synchronously (or `0` while running).
 */
export async function runCli(argv = process.argv.slice(2)) {
  const config = loadBridgeConfig();
  const flags = new Set(argv);

  for (const arg of argv) {
    if (
      arg !== "--setup-help" &&
      arg !== "--help" &&
      arg !== "-h" &&
      arg !== "--version" &&
      arg !== "-v"
    ) {
      process.stderr.write(
        `[kaoticon-mcp] Unknown argument "${arg}". Run with --help for usage.\n`,
      );
      return 2;
    }
  }

  if (flags.has("--version") || flags.has("-v")) {
    process.stdout.write(`${config.version}\n`);
    return 0;
  }
  if (flags.has("--setup-help")) {
    process.stdout.write(formatSetupHelp(config));
    return 0;
  }
  if (flags.has("--help") || flags.has("-h")) {
    process.stdout.write(formatHelp(config));
    return 0;
  }

  // Defense-in-depth: redirect accidental console output from any dependency away from stdout.
  const redirectConsole = (...args) => {
    const line = args
      .map((value) => (value instanceof Error ? value.message : String(value)))
      .join(" ");
    process.stderr.write(`[kaoticon-mcp] ${line}\n`);
  };
  console.log = redirectConsole;
  console.info = redirectConsole;
  console.debug = redirectConsole;
  console.warn = redirectConsole;
  console.error = redirectConsole;

  const bridge = startBridge({ config });
  const shutdown = () => {
    void bridge.close().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  try {
    await bridge.ready;
  } catch (error) {
    process.stderr.write(
      `[kaoticon-mcp] Failed to connect to ${config.mcpUrl}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    await bridge.close();
    return 1;
  }

  return 0;
}

let isEntrypoint = false;
if (process.argv[1]) {
  try {
    isEntrypoint = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    isEntrypoint = import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isEntrypoint) {
  const exitCode = await runCli();
  if (exitCode !== 0 || process.argv.slice(2).length > 0) {
    process.exit(exitCode);
  }
}
