import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/client/stdio";
import {
  McpServer,
  ResourceTemplate,
  createMcpHandler,
  isLegacyRequest,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { loadBridgeConfig, startBridge } from "./index.mjs";
import {
  createBridgeOAuthProvider,
  isValidClientMetadataUrl,
  openBrowser,
} from "./oauth.mjs";

const BRIDGE_DIR = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ENTRY = path.join(BRIDGE_DIR, "index.mjs");
const CONFIG_FILE = path.join(BRIDGE_DIR, "config.json");
const PACKAGE_FILE = path.join(BRIDGE_DIR, "package.json");

/**
 * Create a temporary state directory for isolated OAuth file persistence tests.
 *
 * @returns {Promise<string>}
 */
async function makeTempDir() {
  return await fs.mkdtemp(path.join(os.tmpdir(), "kaoticon-mcp-bridge-test-"));
}

/**
 * Start a Node HTTP server listening on `127.0.0.1:0` and return its origin URL and close helper.
 *
 * @param {http.RequestListener} handler - Request listener.
 * @returns {Promise<{ origin: string, port: number, server: http.Server, close: () => Promise<void> }>}
 */
async function startHttpServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP server address");
  }
  return {
    server,
    port: address.port,
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

/**
 * Convert a Node `IncomingMessage` into a Web Standard `Request`.
 *
 * @param {http.IncomingMessage} req - Incoming HTTP request.
 * @param {string} origin - Server base origin.
 * @returns {Promise<Request>}
 */
async function toWebRequest(req, origin) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const body = hasBody && chunks.length > 0 ? Buffer.concat(chunks) : undefined;
  return new Request(new URL(req.url || "/", origin), {
    method: req.method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
}

/**
 * Write a Web Standard `Response` onto a Node `ServerResponse`.
 *
 * @param {http.ServerResponse} res - Node HTTP response.
 * @param {Response} webResponse - Web `Response`.
 * @returns {Promise<void>}
 */
async function sendWebResponse(res, webResponse) {
  const headers = {};
  for (const [key, value] of webResponse.headers.entries()) {
    headers[key] = value;
  }
  res.writeHead(webResponse.status, headers);
  const buffer = Buffer.from(await webResponse.arrayBuffer());
  res.end(buffer);
}

/**
 * Construct a real `@modelcontextprotocol/server` `McpServer` exposing tools,
 * resources, resource templates, prompts, and prompt completions for bridge proxy tests.
 *
 * @param {{ authContext: Record<string, any> }} ctx - Verified auth context from HTTP handler.
 * @returns {McpServer}
 */
function buildFixtureMcpServer({ authContext }) {
  const server = new McpServer({
    name: "kaoticon-test-upstream",
    version: "1.0.0",
  });

  server.registerTool(
    "kaoticon_whoami",
    {
      description: "Return active authentication context seen by the upstream MCP server.",
      inputSchema: {},
    },
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(authContext),
        },
      ],
      structuredContent: authContext,
    }),
  );

  server.registerTool(
    "lintel_echo_gate",
    {
      description: "Echo input message or return a tool-level error payload when requested.",
      inputSchema: {
        message: z.string(),
        failTool: z.boolean().optional(),
      },
    },
    async ({ message, failTool }) => ({
      content: [{ type: "text", text: failTool ? `gate_failed:${message}` : `ok:${message}` }],
      isError: Boolean(failTool),
    }),
  );

  server.registerResource(
    "kaoticon-plans",
    "kaoticon://plans",
    {
      title: "Kaoticon Plans",
      description: "Static plans resource fixture",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.toString(),
          mimeType: "application/json",
          text: JSON.stringify({ plans: ["free", "pro", "team"] }),
        },
      ],
    }),
  );

  server.registerResource(
    "kaoticon-run-summary",
    new ResourceTemplate("kaoticon://runs/{runId}", { list: undefined }),
    {
      title: "Run Summary",
      description: "Template resource for a Lintel run",
      mimeType: "application/json",
    },
    async (uri, { runId }) => ({
      contents: [
        {
          uri: uri.toString(),
          mimeType: "application/json",
          text: JSON.stringify({ runId, status: "completed" }),
        },
      ],
    }),
  );

  server.registerPrompt(
    "audit-repo-pqc-readiness",
    {
      title: "Audit Repository PQC Readiness",
      description: "Prepare a PQC readiness audit prompt",
      argsSchema: {
        repo: z.string(),
      },
    },
    ({ repo }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Audit ${repo} for PQC readiness.`,
          },
        },
      ],
    }),
  );

  // Also test completion/complete if supported by server capabilities
  server.server.registerCapabilities({ completions: {} });
  server.server.setRequestHandler("completion/complete", async (request) => {
    const prefix = String(request.params.argument?.value ?? "");
    return {
      completion: {
        values: ["kaoticon/lintel", "kaoticon/portico"].filter((item) =>
          item.startsWith(prefix),
        ),
        hasMore: false,
      },
    };
  });

  return server;
}

/**
 * Create a Web Request handler wrapping `createMcpHandler` + 2025 stateless fallback
 * matching `server/mcp/server.mjs` behavior.
 *
 * @param {(request: Request) => Promise<{ ok: true, authContext: Record<string, any> } | { ok: false, response: Response }>} authenticate - Request authenticator.
 * @returns {(request: Request) => Promise<Response>}
 */
function createUpstreamMcpWebHandler(authenticate) {
  const modernHandler = createMcpHandler(
    ({ authInfo }) => buildFixtureMcpServer({ authContext: authInfo?.extra ?? {} }),
    {
      legacy: "reject",
      responseMode: "json",
      logger: {
        debug() {},
        info() {},
        warn() {},
        error() {},
      },
    },
  );

  return async (request) => {
    if (request.method === "GET" || request.method === "DELETE") {
      return Response.json(
        { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null },
        { status: 405, headers: { allow: "POST" } },
      );
    }

    const authResult = await authenticate(request);
    if (!authResult.ok) return authResult.response;
    const authInfo = {
      token: authResult.authContext.token ?? "",
      clientId: authResult.authContext.clientId ?? "test",
      scopes: authResult.authContext.scopes ?? [],
      extra: authResult.authContext,
    };

    if (await isLegacyRequest(request)) {
      const server = buildFixtureMcpServer({ authContext: authResult.authContext });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      try {
        await server.connect(transport);
        return await transport.handleRequest(request, { authInfo });
      } finally {
        await transport.close().catch(() => {});
        await server.close().catch(() => {});
      }
    }

    return await modernHandler.fetch(request, { authInfo });
  };
}

/**
 * Create a real local OAuth 2.1 Authorization Server (PKCE S256, RFC 9207 `iss`,
 * RFC 8707 `resource`, DCR and/or CIMD, refresh-token rotation) plus protected `/mcp` handler.
 *
 * @param {{
 *   supportCimd?: boolean,
 *   expectedCimdUrl?: string,
 *   originOverride?: string,
 * }} [options] - Server options.
 */
async function startOAuthTestServer({
  supportCimd = false,
  expectedCimdUrl,
  originOverride,
} = {}) {
  const state = {
    requests: [],
    dcrRegistrations: [],
    authorizeCalls: [],
    tokenCalls: [],
    registeredClients: new Map(),
    authCodes: new Map(),
    activeAccessTokens: new Map(),
    expiredAccessTokens: new Set(),
    refreshTokens: new Map(),
    tokenCounter: 0,
    nextAuthorizeError: null,
  };

  let publicOrigin = originOverride ?? "";

  const mcpHandler = createUpstreamMcpWebHandler(async (request) => {
    const authHeader = request.headers.get("authorization") || "";
    if (!authHeader.startsWith("Bearer ")) {
      return {
        ok: false,
        response: new Response(JSON.stringify({ error: "authentication_required" }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            "www-authenticate": `Bearer resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource/mcp", scope="lintel:read lintel:scan"`,
          },
        }),
      };
    }
    const token = authHeader.slice("Bearer ".length).trim();
    const record = state.activeAccessTokens.get(token);
    if (!record || state.expiredAccessTokens.has(token)) {
      return {
        ok: false,
        response: new Response(JSON.stringify({ error: "invalid_token" }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            "www-authenticate": `Bearer error="invalid_token", resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource/mcp", scope="lintel:read lintel:scan"`,
          },
        }),
      };
    }
    return {
      ok: true,
      authContext: {
        authType: "oauth",
        clientId: record.clientId,
        scopes: record.scope.split(" ").filter(Boolean),
        token,
        userAgent: request.headers.get("user-agent") || "",
      },
    };
  });

  const handleWebRequest = async (request) => {
    const url = new URL(request.url);
    state.requests.push({
      method: request.method,
      pathname: url.pathname,
      authorization: request.headers.get("authorization"),
      userAgent: request.headers.get("user-agent"),
    });

    if (
      url.pathname === "/.well-known/oauth-protected-resource/mcp" ||
      url.pathname === "/.well-known/oauth-protected-resource"
    ) {
      return Response.json({
        resource: `${publicOrigin}/mcp`,
        authorization_servers: [publicOrigin],
        scopes_supported: ["lintel:read", "lintel:scan", "portico:check"],
      });
    }

    if (
      url.pathname === "/.well-known/oauth-authorization-server" ||
      url.pathname === "/.well-known/openid-configuration"
    ) {
      return Response.json({
        issuer: publicOrigin,
        authorization_endpoint: `${publicOrigin}/oauth2/authorize`,
        token_endpoint: `${publicOrigin}/oauth2/token`,
        registration_endpoint: `${publicOrigin}/oauth2/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["lintel:read", "lintel:scan", "portico:check", "offline_access"],
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: supportCimd,
      });
    }

    if (supportCimd && expectedCimdUrl && url.href === expectedCimdUrl) {
      return Response.json({
        client_id: expectedCimdUrl,
        client_name: "Kaoticon MCP Bridge",
        redirect_uris: ["http://127.0.0.1/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
    }

    if (url.pathname === "/oauth2/register" && request.method === "POST") {
      const body = await request.json();
      const clientId = `dcr_client_${crypto.randomBytes(6).toString("hex")}`;
      const record = {
        client_id: clientId,
        token_endpoint_auth_method: body.token_endpoint_auth_method ?? "none",
        redirect_uris: body.redirect_uris ?? [],
        grant_types: body.grant_types ?? ["authorization_code", "refresh_token"],
        response_types: body.response_types ?? ["code"],
        client_name: body.client_name ?? "Dynamic Client",
      };
      state.registeredClients.set(clientId, record);
      state.dcrRegistrations.push(record);
      return Response.json(record, { status: 201 });
    }

    if (url.pathname === "/oauth2/authorize" && request.method === "GET") {
      const clientId = url.searchParams.get("client_id") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const codeChallenge = url.searchParams.get("code_challenge") ?? "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
      const authState = url.searchParams.get("state") ?? "";
      const scope = url.searchParams.get("scope") ?? "lintel:read lintel:scan";
      const resource = url.searchParams.get("resource") ?? "";

      state.authorizeCalls.push({
        clientId,
        redirectUri,
        codeChallengeMethod,
        scope,
        resource,
      });

      if (codeChallengeMethod !== "S256" || !codeChallenge) {
        return Response.json({ error: "invalid_request", error_description: "PKCE S256 required" }, { status: 400 });
      }
      if (supportCimd && expectedCimdUrl) {
        assert.equal(clientId, expectedCimdUrl);
      } else {
        assert.ok(state.registeredClients.has(clientId), `Unknown DCR client_id ${clientId}`);
      }

      const redirectTarget = new URL(redirectUri);
      if (state.nextAuthorizeError) {
        redirectTarget.searchParams.set("error", state.nextAuthorizeError.error);
        redirectTarget.searchParams.set(
          "error_description",
          state.nextAuthorizeError.errorDescription,
        );
        if (authState) redirectTarget.searchParams.set("state", authState);
        redirectTarget.searchParams.set("iss", publicOrigin);
        state.nextAuthorizeError = null;
        return Response.redirect(redirectTarget.toString(), 302);
      }

      const code = `code_${crypto.randomBytes(12).toString("hex")}`;
      state.authCodes.set(code, {
        clientId,
        redirectUri,
        codeChallenge,
        scope,
        resource,
      });

      redirectTarget.searchParams.set("code", code);
      if (authState) redirectTarget.searchParams.set("state", authState);
      redirectTarget.searchParams.set("iss", publicOrigin);
      return Response.redirect(redirectTarget.toString(), 302);
    }

    if (url.pathname === "/oauth2/token" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      const grantType = form.get("grant_type");
      const clientId = form.get("client_id") ?? "";
      state.tokenCalls.push({
        grantType,
        clientId,
        resource: form.get("resource"),
      });

      if (grantType === "authorization_code") {
        const code = form.get("code") ?? "";
        const codeVerifier = form.get("code_verifier") ?? "";
        const redirectUri = form.get("redirect_uri") ?? "";
        const codeRecord = state.authCodes.get(code);
        if (!codeRecord) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        state.authCodes.delete(code);
        const expectedChallenge = crypto
          .createHash("sha256")
          .update(codeVerifier)
          .digest("base64url");
        if (
          expectedChallenge !== codeRecord.codeChallenge ||
          clientId !== codeRecord.clientId ||
          redirectUri !== codeRecord.redirectUri
        ) {
          return Response.json(
            { error: "invalid_grant", error_description: "PKCE or redirect_uri mismatch" },
            { status: 400 },
          );
        }

        state.tokenCounter += 1;
        const accessToken = `atk_${state.tokenCounter}_${crypto.randomBytes(8).toString("hex")}`;
        const refreshToken = `rtk_${state.tokenCounter}_${crypto.randomBytes(8).toString("hex")}`;
        state.activeAccessTokens.set(accessToken, {
          clientId,
          scope: codeRecord.scope,
        });
        state.refreshTokens.set(refreshToken, {
          clientId,
          scope: codeRecord.scope,
        });
        return Response.json({
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: refreshToken,
          scope: codeRecord.scope,
        });
      }

      if (grantType === "refresh_token") {
        const refreshToken = form.get("refresh_token") ?? "";
        const refreshRecord = state.refreshTokens.get(refreshToken);
        if (!refreshRecord || refreshRecord.clientId !== clientId) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        state.refreshTokens.delete(refreshToken);
        state.tokenCounter += 1;
        const accessToken = `atk_${state.tokenCounter}_${crypto.randomBytes(8).toString("hex")}`;
        const nextRefreshToken = `rtk_${state.tokenCounter}_${crypto.randomBytes(8).toString("hex")}`;
        state.activeAccessTokens.set(accessToken, {
          clientId,
          scope: refreshRecord.scope,
        });
        state.refreshTokens.set(nextRefreshToken, {
          clientId,
          scope: refreshRecord.scope,
        });
        return Response.json({
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: nextRefreshToken,
          scope: refreshRecord.scope,
        });
      }

      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }

    if (url.pathname === "/mcp") {
      return await mcpHandler(request);
    }

    return new Response("Not found", { status: 404 });
  };

  if (originOverride) {
    return {
      origin: publicOrigin,
      mcpUrl: `${publicOrigin}/mcp`,
      state,
      handleWebRequest,
      close: async () => {},
    };
  }

  const httpSrv = await startHttpServer(async (req, res) => {
    try {
      const webReq = await toWebRequest(req, httpSrv.origin);
      const webRes = await handleWebRequest(webReq);
      await sendWebResponse(res, webRes);
    } catch (error) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(error instanceof Error ? error.message : String(error));
    }
  });
  publicOrigin = httpSrv.origin;

  return {
    origin: httpSrv.origin,
    mcpUrl: `${httpSrv.origin}/mcp`,
    state,
    handleWebRequest,
    close: httpSrv.close,
  };
}

/**
 * Simulate the user's browser visiting `authorizationUrl` and following the single-hop
 * redirect to the local loopback callback server, returning the callback HTTP status & body.
 *
 * @param {string} authorizationUrl - Authorization URL produced by SDK `startAuthorization`.
 * @returns {Promise<{ status: number, body: string }>}
 */
async function simulateBrowserAuthorize(authorizationUrl) {
  const authRes = await fetch(authorizationUrl, { redirect: "manual" });
  const location = authRes.headers.get("location");
  assert.ok(location, `Expected 302 redirect from /oauth2/authorize, got ${authRes.status}`);
  const callbackRes = await fetch(location);
  const body = await callbackRes.text();
  return { status: callbackRes.status, body };
}

/**
 * Run a CLI flag invocation against `index.mjs` and capture exit code, stdout, and stderr.
 *
 * @param {string[]} args - CLI arguments.
 * @param {Record<string, string>} [extraEnv] - Optional env overrides.
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
async function runCliProcess(args, extraEnv = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BRIDGE_ENTRY, ...args], {
      env: { ...getDefaultEnvironment(), ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

test("config loading applies defaults from config.json and validates env overrides", async () => {
  const fileConfig = JSON.parse(await fs.readFile(CONFIG_FILE, "utf8"));
  const pkg = JSON.parse(await fs.readFile(PACKAGE_FILE, "utf8"));

  const defaults = loadBridgeConfig({ env: {} });
  assert.equal(defaults.version, pkg.version);
  assert.equal(defaults.mcpUrl, fileConfig.mcpUrl);
  assert.equal(defaults.clientMetadataUrl, fileConfig.clientMetadataUrl);
  assert.equal(defaults.callbackHost, fileConfig.callbackHost);
  assert.equal(defaults.callbackPort, fileConfig.callbackPort);
  assert.equal(defaults.authMode, "oauth");

  const overridden = loadBridgeConfig({
    env: {
      KAOTICON_MCP_URL: "https://staging.kaoticon.com/mcp",
      KAOTICON_MCP_CALLBACK_PORT: "41234",
      KAOTICON_MCP_CLIENT_METADATA_URL: "",
      KAOTICON_API_KEY: "lnt_override_key",
    },
  });
  assert.equal(overridden.mcpUrl, "https://staging.kaoticon.com/mcp");
  assert.equal(overridden.callbackPort, 41234);
  assert.equal(overridden.clientMetadataUrl, undefined);
  assert.equal(overridden.authMode, "api-key");
  assert.equal(overridden.apiKey, "lnt_override_key");

  assert.throws(
    () => loadBridgeConfig({ env: { KAOTICON_MCP_CALLBACK_PORT: "not-a-port" } }),
    /KAOTICON_MCP_CALLBACK_PORT/,
  );
  assert.throws(
    () => loadBridgeConfig({ env: { KAOTICON_MCP_CALLBACK_PORT: "70000" } }),
    /KAOTICON_MCP_CALLBACK_PORT/,
  );
  assert.throws(
    () => loadBridgeConfig({ env: { KAOTICON_MCP_URL: "ftp://invalid.example/mcp" } }),
    /mcpUrl/,
  );
});

test("CLI --version, --help, --setup-help, and unknown flags behave cleanly", async () => {
  const pkg = JSON.parse(await fs.readFile(PACKAGE_FILE, "utf8"));

  const ver = await runCliProcess(["--version"]);
  assert.equal(ver.code, 0);
  assert.equal(ver.stdout.trim(), pkg.version);
  assert.equal(ver.stderr, "");

  const setup = await runCliProcess(["--setup-help"], {
    KAOTICON_MCP_URL: "https://staging.kaoticon.com/mcp",
  });
  assert.equal(setup.code, 0);
  assert.equal(setup.stderr, "");
  assert.match(setup.stdout, /Claude Code/);
  assert.match(setup.stdout, /Cursor/);
  assert.match(setup.stdout, /VS Code/);
  assert.match(setup.stdout, /Claude Desktop/);
  assert.match(setup.stdout, /Codex CLI/);
  assert.match(setup.stdout, /Claude\.ai & ChatGPT/);
  assert.match(setup.stdout, /https:\/\/staging\.kaoticon\.com\/mcp/);

  const help = await runCliProcess(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /KAOTICON_API_KEY/);
  assert.match(help.stdout, /--setup-help/);

  const badFlag = await runCliProcess(["--unknown-flag"]);
  assert.equal(badFlag.code, 2);
  assert.equal(badFlag.stdout, "");
  assert.match(badFlag.stderr, /Unknown argument/);
});

test("API-key mode child process forwards MCP methods with Bearer + User-Agent and zero non-MCP stdout", async () => {
  const pkg = JSON.parse(await fs.readFile(PACKAGE_FILE, "utf8"));
  const seenRequests = [];

  const mcpHandler = createUpstreamMcpWebHandler(async (request) => {
    seenRequests.push({
      authorization: request.headers.get("authorization"),
      userAgent: request.headers.get("user-agent"),
    });
    const auth = request.headers.get("authorization");
    if (auth !== "Bearer lnt_test_org_key_123") {
      return {
        ok: false,
        response: new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      };
    }
    return {
      ok: true,
      authContext: {
        authType: "api_key",
        organizationId: "org_test_1",
        token: "lnt_test_org_key_123",
      },
    };
  });

  const server = await startHttpServer(async (req, res) => {
    const webReq = await toWebRequest(req, server.origin);
    if (new URL(webReq.url).pathname !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    const webRes = await mcpHandler(webReq);
    await sendWebResponse(res, webRes);
  });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BRIDGE_ENTRY],
    env: {
      ...getDefaultEnvironment(),
      KAOTICON_API_KEY: "lnt_test_org_key_123",
      KAOTICON_MCP_URL: `${server.origin}/mcp`,
    },
    stderr: "pipe",
  });

  let stderrText = "";
  transport.stderr?.on("data", (chunk) => {
    stderrText += chunk.toString("utf8");
  });

  const client = new Client({ name: "bridge-test-client", version: "1.0.0" });

  try {
    await client.connect(transport);

    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((t) => t.name).sort(),
      ["kaoticon_whoami", "lintel_echo_gate"],
    );

    const whoami = await client.callTool({ name: "kaoticon_whoami", arguments: {} });
    assert.equal(whoami.structuredContent.authType, "api_key");
    assert.equal(whoami.structuredContent.organizationId, "org_test_1");

    const toolErr = await client.callTool({
      name: "lintel_echo_gate",
      arguments: { message: "check-1", failTool: true },
    });
    assert.equal(toolErr.isError, true);
    assert.equal(toolErr.content[0].text, "gate_failed:check-1");

    const resources = await client.listResources();
    assert.equal(resources.resources[0].uri, "kaoticon://plans");

    const templates = await client.listResourceTemplates();
    assert.equal(templates.resourceTemplates[0].uriTemplate, "kaoticon://runs/{runId}");

    const readPlans = await client.readResource({ uri: "kaoticon://plans" });
    assert.deepEqual(JSON.parse(readPlans.contents[0].text), {
      plans: ["free", "pro", "team"],
    });

    const readRun = await client.readResource({ uri: "kaoticon://runs/run_abc" });
    assert.deepEqual(JSON.parse(readRun.contents[0].text), {
      runId: "run_abc",
      status: "completed",
    });

    const prompts = await client.listPrompts();
    assert.equal(prompts.prompts[0].name, "audit-repo-pqc-readiness");

    const promptRes = await client.getPrompt({
      name: "audit-repo-pqc-readiness",
      arguments: { repo: "kaoticon/kaoticon" },
    });
    assert.match(promptRes.messages[0].content.text, /kaoticon\/kaoticon/);

    const completion = await client.complete({
      ref: { type: "ref/prompt", name: "audit-repo-pqc-readiness" },
      argument: { name: "repo", value: "kaoticon/l" },
    });
    assert.deepEqual(completion.completion.values, ["kaoticon/lintel"]);

    assert.ok(seenRequests.length > 0);
    for (const reqInfo of seenRequests) {
      assert.equal(reqInfo.authorization, "Bearer lnt_test_org_key_123");
      assert.equal(reqInfo.userAgent, `kaoticon-mcp/${pkg.version}`);
    }

    assert.match(
      stderrText,
      new RegExp(`kaoticon-mcp v${pkg.version} connected to .*\\/mcp \\(api-key mode\\)`),
    );
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    await server.close();
  }

  // Raw wire check: verify EVERY stdout line emitted by the child process is valid JSON-RPC 2.0.
  const server2 = await startHttpServer(async (req, res) => {
    const webReq = await toWebRequest(req, server2.origin);
    const webRes = await mcpHandler(webReq);
    await sendWebResponse(res, webRes);
  });

  const wireCheck = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BRIDGE_ENTRY], {
      env: {
        ...getDefaultEnvironment(),
        KAOTICON_API_KEY: "lnt_test_org_key_123",
        KAOTICON_MCP_URL: `${server2.origin}/mcp`,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let initializedSent = false;
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      const lines = stdout.trim().split("\n").filter(Boolean);
      if (!initializedSent && lines.length >= 1) {
        initializedSent = true;
        sendLine({ jsonrpc: "2.0", method: "notifications/initialized" });
        sendLine({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      } else if (lines.length >= 2) {
        child.stdin.end();
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));

    const sendLine = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    sendLine({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "raw-wire-probe", version: "1.0.0" },
      },
    });
  });

  await server2.close();
  const stdoutLines = wireCheck.stdout.trim().split("\n").filter(Boolean);
  assert.equal(stdoutLines.length, 2);
  for (const line of stdoutLines) {
    const parsed = JSON.parse(line);
    assert.equal(parsed.jsonrpc, "2.0");
  }
  assert.match(wireCheck.stderr, /connected to/);
});

test("OAuth DCR flow completes via real child process, stores 0600 tokens with issuer, reuses, and refreshes on 401", async () => {
  const stateDir = await makeTempDir();
  const oauthServer = await startOAuthTestServer({ supportCimd: false });

  try {
    // 1. Spawn real child process in OAuth mode with KAOTICON_MCP_NO_BROWSER=1 and ephemeral callbackPort=0.
    const childEnv = {
      ...getDefaultEnvironment(),
      KAOTICON_MCP_URL: oauthServer.mcpUrl,
      KAOTICON_MCP_CLIENT_METADATA_URL: "",
      KAOTICON_MCP_CALLBACK_PORT: "0",
      KAOTICON_MCP_STATE_DIR: stateDir,
      KAOTICON_MCP_NO_BROWSER: "1",
    };

    const transport1 = new StdioClientTransport({
      command: process.execPath,
      args: [BRIDGE_ENTRY],
      env: childEnv,
      stderr: "pipe",
    });

    let capturedBrowserPromise;
    let stderrAcc = "";
    transport1.stderr?.on("data", (chunk) => {
      stderrAcc += chunk.toString("utf8");
      const match = stderrAcc.match(/https?:\/\/127\.0\.0\.1:\d+\/oauth2\/authorize\S+/);
      if (match && !capturedBrowserPromise) {
        capturedBrowserPromise = simulateBrowserAuthorize(match[0]).then((res) => {
          assert.equal(res.status, 200);
          assert.match(res.body, /Close this tab and return to your coding agent/);
        });
      }
    });

    const client1 = new Client({ name: "oauth-child-client", version: "1.0.0" });

    await client1.connect(transport1);
    assert.ok(capturedBrowserPromise, "Expected bridge to print OAuth authorization URL to stderr");
    await capturedBrowserPromise;

    const whoami1 = await client1.callTool({ name: "kaoticon_whoami", arguments: {} });
    assert.equal(whoami1.structuredContent.authType, "oauth");
    const firstAccessToken = whoami1.structuredContent.token;
    assert.ok(firstAccessToken.startsWith("atk_1_"));
    assert.equal(oauthServer.state.dcrRegistrations.length, 1);
    assert.equal(oauthServer.state.authorizeCalls.length, 1);

    await client1.close();
    await transport1.close();

    // Verify 0o700 dir and 0o600 credentials file with issuer stamp preserved.
    const dirStat = await fs.stat(stateDir);
    assert.equal(dirStat.mode & 0o777, 0o700);
    const credPath = path.join(stateDir, "credentials.json");
    const fileStat = await fs.stat(credPath);
    assert.equal(fileStat.mode & 0o777, 0o600);

    const savedJson = JSON.parse(await fs.readFile(credPath, "utf8"));
    const serverEntry = Object.values(savedJson.servers)[0];
    assert.equal(serverEntry.lastIssuer, oauthServer.origin);
    assert.equal(
      serverEntry.tokensByIssuer[oauthServer.origin].access_token,
      firstAccessToken,
    );
    assert.equal(
      serverEntry.tokensByIssuer[oauthServer.origin].issuer,
      oauthServer.origin,
    );
    assert.equal(
      serverEntry.clientsByIssuer[oauthServer.origin].issuer,
      oauthServer.origin,
    );

    // Check provider.tokens() contract: undefined ctx returns latest token, mismatched issuer returns undefined.
    const checkProvider = createBridgeOAuthProvider({
      mcpUrl: oauthServer.mcpUrl,
      callbackHost: "127.0.0.1",
      callbackPort: 0,
      stateDir,
    });
    assert.equal((await checkProvider.tokens())?.access_token, firstAccessToken);
    assert.equal(
      (await checkProvider.tokens({ issuer: oauthServer.origin }))?.access_token,
      firstAccessToken,
    );
    assert.equal(
      await checkProvider.tokens({ issuer: "https://different-issuer.example" }),
      undefined,
    );

    // 2. Second bridge session reuses saved access token without launching browser, then refreshes on 401!
    const stdinPipe = new PassThrough();
    const stdoutPipe = new PassThrough();
    const stderrPipe = new PassThrough();
    let browserOpenedOnReuse = 0;

    const bridge2 = startBridge({
      config: loadBridgeConfig({ env: childEnv }),
      env: childEnv,
      stderr: stderrPipe,
      transport: new StdioServerTransport(stdinPipe, stdoutPipe),
      openBrowserImpl: () => {
        browserOpenedOnReuse += 1;
      },
    });

    const clientReadPipe = new PassThrough();
    const clientWritePipe = new PassThrough();
    stdoutPipe.pipe(clientReadPipe);
    clientWritePipe.pipe(stdinPipe);

    const client2 = new Client(
      { name: "oauth-reuse-client", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    await client2.connect(new StdioServerTransport(clientReadPipe, clientWritePipe));

    const whoami2 = await client2.callTool({ name: "kaoticon_whoami", arguments: {} });
    assert.equal(whoami2.structuredContent.token, firstAccessToken);
    assert.equal(browserOpenedOnReuse, 0);

    // Expire atk_1_* on the resource server -> 401 challenge -> transparent refresh_token grant!
    oauthServer.state.expiredAccessTokens.add(firstAccessToken);

    const whoami3 = await client2.callTool({ name: "kaoticon_whoami", arguments: {} });
    const refreshedAccessToken = whoami3.structuredContent.token;
    assert.ok(refreshedAccessToken.startsWith("atk_2_"));
    assert.notEqual(refreshedAccessToken, firstAccessToken);
    assert.equal(browserOpenedOnReuse, 0);
    assert.equal(
      oauthServer.state.tokenCalls.filter((c) => c.grantType === "refresh_token").length,
      1,
    );

    const updatedJson = JSON.parse(await fs.readFile(credPath, "utf8"));
    const updatedEntry = Object.values(updatedJson.servers)[0];
    assert.equal(
      updatedEntry.tokensByIssuer[oauthServer.origin].access_token,
      refreshedAccessToken,
    );
    assert.equal(
      updatedEntry.tokensByIssuer[oauthServer.origin].issuer,
      oauthServer.origin,
    );

    await client2.close();
    await bridge2.close();

    // 3. Revoke BOTH access token and refresh token -> mid-session 401 triggers interactive re-auth cleanly.
    let reauthBrowserUrl;
    const stdin3 = new PassThrough();
    const stdout3 = new PassThrough();
    const stderr3 = new PassThrough();
    const bridge3 = startBridge({
      config: loadBridgeConfig({ env: childEnv }),
      env: childEnv,
      stderr: stderr3,
      transport: new StdioServerTransport(stdin3, stdout3),
      openBrowserImpl: async (authUrl) => {
        reauthBrowserUrl = authUrl;
        const res = await simulateBrowserAuthorize(authUrl);
        assert.equal(res.status, 200);
      },
    });
    const read3 = new PassThrough();
    const write3 = new PassThrough();
    stdout3.pipe(read3);
    write3.pipe(stdin3);
    const client3 = new Client({ name: "oauth-reauth-client", version: "1.0.0" });
    await client3.connect(new StdioServerTransport(read3, write3));

    // Invalidate active access token AND all refresh tokens mid-session.
    oauthServer.state.expiredAccessTokens.add(refreshedAccessToken);
    oauthServer.state.refreshTokens.clear();

    const whoami4 = await client3.callTool({ name: "kaoticon_whoami", arguments: {} });
    assert.ok(reauthBrowserUrl, "Expected interactive browser re-auth after invalid_grant");
    assert.ok(whoami4.structuredContent.token.startsWith("atk_3_"));
    assert.notEqual(whoami4.structuredContent.token, refreshedAccessToken);

    await client3.close();
    await bridge3.close();
  } finally {
    await oauthServer.close();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("API-key mode exits non-zero cleanly when server rejects unauthorized key without polluting stdout", async () => {
  const mcpHandler = createUpstreamMcpWebHandler(async () => ({
    ok: false,
    response: new Response(JSON.stringify({ error: "invalid_api_key" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    }),
  }));
  const server = await startHttpServer(async (req, res) => {
    const webReq = await toWebRequest(req, server.origin);
    const webRes = await mcpHandler(webReq);
    await sendWebResponse(res, webRes);
  });

  try {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [BRIDGE_ENTRY], {
        env: {
          ...getDefaultEnvironment(),
          KAOTICON_API_KEY: "lnt_bad_key",
          KAOTICON_MCP_URL: `${server.origin}/mcp`,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, stdout, stderr }));
    });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Failed to connect/);
  } finally {
    await server.close();
  }
});

test("OAuth provider handles EADDRINUSE fallback, error callbacks, state mismatches, and CIMD HTTPS URLs", async () => {
  // 1. Validate clientMetadataUrl rules (HTTPS + non-root path only).
  assert.equal(
    isValidClientMetadataUrl("https://kaoticon.com/oauth/clients/kaoticon-mcp.json"),
    true,
  );
  assert.equal(isValidClientMetadataUrl("https://kaoticon.com/"), false);
  assert.equal(isValidClientMetadataUrl("http://127.0.0.1/client.json"), false);
  assert.equal(isValidClientMetadataUrl(""), false);

  const cimdProvider = createBridgeOAuthProvider({
    mcpUrl: "https://kaoticon.com/mcp",
    clientMetadataUrl: "https://kaoticon.com/oauth/clients/kaoticon-mcp.json",
    callbackHost: "127.0.0.1",
    callbackPort: 38741,
  });
  assert.equal(
    cimdProvider.clientMetadataUrl,
    "https://kaoticon.com/oauth/clients/kaoticon-mcp.json",
  );
  assert.equal(cimdProvider.redirectUrl, "http://127.0.0.1:38741/callback");

  const nonHttpsProvider = createBridgeOAuthProvider({
    mcpUrl: "http://127.0.0.1:4176/mcp",
    clientMetadataUrl: "http://127.0.0.1:4176/client.json",
    callbackHost: "127.0.0.1",
    callbackPort: 38741,
    stderr: new PassThrough(),
  });
  assert.equal(nonHttpsProvider.clientMetadataUrl, undefined);

  // 2. Full CIMD flow over HTTPS URLs via custom fetchImpl (verifies zero DCR calls).
  const cimdStateDir = await makeTempDir();
  const cimdServer = await startOAuthTestServer({
    supportCimd: true,
    expectedCimdUrl: "https://kaoticon.test/oauth/clients/kaoticon-mcp.json",
    originOverride: "https://kaoticon.test",
  });

  const cimdFetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    return await cimdServer.handleWebRequest(req);
  };

  const cimdStdin = new PassThrough();
  const cimdStdout = new PassThrough();
  const cimdStderr = new PassThrough();
  const cimdEnv = {
    KAOTICON_MCP_URL: "https://kaoticon.test/mcp",
    KAOTICON_MCP_CLIENT_METADATA_URL: "https://kaoticon.test/oauth/clients/kaoticon-mcp.json",
    KAOTICON_MCP_CALLBACK_PORT: "0",
    KAOTICON_MCP_STATE_DIR: cimdStateDir,
  };
  const cimdBridge = startBridge({
    config: loadBridgeConfig({ env: cimdEnv }),
    env: cimdEnv,
    stderr: cimdStderr,
    transport: new StdioServerTransport(cimdStdin, cimdStdout),
    fetchImpl: cimdFetch,
    openBrowserImpl: async (authUrl) => {
      const parsed = new URL(authUrl);
      assert.equal(
        parsed.searchParams.get("client_id"),
        "https://kaoticon.test/oauth/clients/kaoticon-mcp.json",
      );
      const authRes = await cimdFetch(authUrl, { redirect: "manual" });
      const callbackUrl = authRes.headers.get("location");
      assert.ok(callbackUrl);
      const cbRes = await fetch(callbackUrl);
      assert.equal(cbRes.status, 200);
    },
  });

  const cimdRead = new PassThrough();
  const cimdWrite = new PassThrough();
  cimdStdout.pipe(cimdRead);
  cimdWrite.pipe(cimdStdin);
  const cimdClient = new Client(
    { name: "cimd-client", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );

  try {
    await cimdClient.connect(new StdioServerTransport(cimdRead, cimdWrite));
    const whoami = await cimdClient.callTool({ name: "kaoticon_whoami", arguments: {} });
    assert.equal(
      whoami.structuredContent.clientId,
      "https://kaoticon.test/oauth/clients/kaoticon-mcp.json",
    );
    assert.equal(cimdServer.state.dcrRegistrations.length, 0);
  } finally {
    await cimdClient.close().catch(() => {});
    await cimdBridge.close();
    await fs.rm(cimdStateDir, { recursive: true, force: true });
  }

  // 3. EADDRINUSE fallback on occupied callbackPort + error=access_denied + state mismatch.
  const blocker = await startHttpServer((_req, res) => {
    res.writeHead(200).end("busy");
  });
  const fallbackStateDir = await makeTempDir();
  const oauthServer = await startOAuthTestServer({ supportCimd: false });

  try {
    // 3a. Busy port triggers fallback to ephemeral port 0 and still completes auth cleanly.
    let stderrLog = "";
    const stderrCapture = new PassThrough();
    stderrCapture.on("data", (chunk) => {
      stderrLog += chunk.toString("utf8");
    });

    const fallbackProvider = createBridgeOAuthProvider({
      mcpUrl: oauthServer.mcpUrl,
      callbackHost: "127.0.0.1",
      callbackPort: blocker.port,
      stateDir: fallbackStateDir,
      stderr: stderrCapture,
      openBrowserImpl: async (authUrl) => {
        const res = await simulateBrowserAuthorize(authUrl);
        assert.equal(res.status, 200);
      },
    });

    const dummyTransport = {
      finishAuth: async () => {},
    };
    fallbackProvider.attachTransport(dummyTransport);

    const stateToken = await fallbackProvider.state();
    const authUrl = new URL(`${oauthServer.origin}/oauth2/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", "test-fallback");
    authUrl.searchParams.set("redirect_uri", fallbackProvider.redirectUrl);
    authUrl.searchParams.set("state", stateToken);
    authUrl.searchParams.set("code_challenge", "dummy");
    authUrl.searchParams.set("code_challenge_method", "S256");

    // Register client directly on server for authorize check
    oauthServer.state.registeredClients.set("test-fallback", { client_id: "test-fallback" });
    await fallbackProvider.redirectToAuthorization(authUrl);
    assert.match(stderrLog, /already in use; falling back to an ephemeral loopback port/);
    assert.notEqual(
      new URL(fallbackProvider.redirectUrl).port,
      String(blocker.port),
    );

    // 3b. State mismatch is rejected with 400 and explicit Error.
    const mismatchProvider = createBridgeOAuthProvider({
      mcpUrl: oauthServer.mcpUrl,
      callbackHost: "127.0.0.1",
      callbackPort: 0,
      stateDir: fallbackStateDir,
      stderr: new PassThrough(),
      openBrowserImpl: async (targetUrl) => {
        const parsed = new URL(targetUrl);
        const cbUrl = new URL(parsed.searchParams.get("redirect_uri"));
        cbUrl.searchParams.set("code", "fake_code");
        cbUrl.searchParams.set("state", "tampered_state");
        const cbRes = await fetch(cbUrl);
        assert.equal(cbRes.status, 400);
      },
    });
    const mismatchAuthUrl = new URL(`${oauthServer.origin}/oauth2/authorize`);
    mismatchAuthUrl.searchParams.set("redirect_uri", mismatchProvider.redirectUrl);
    mismatchAuthUrl.searchParams.set("state", "expected_state_123");
    await assert.rejects(
      () => mismatchProvider.redirectToAuthorization(mismatchAuthUrl),
      /OAuth callback state mismatch/,
    );

    // 3c. error=access_denied callback throws explicit OAuthError after issuer validation.
    const deniedProvider = createBridgeOAuthProvider({
      mcpUrl: oauthServer.mcpUrl,
      callbackHost: "127.0.0.1",
      callbackPort: 0,
      stateDir: fallbackStateDir,
      stderr: new PassThrough(),
      openBrowserImpl: async (targetUrl) => {
        const res = await simulateBrowserAuthorize(targetUrl);
        assert.equal(res.status, 400);
        assert.match(res.body, /Authorization was not completed/);
      },
    });
    await deniedProvider.saveDiscoveryState({
      authorizationServerUrl: oauthServer.origin,
      authorizationServerMetadata: {
        issuer: oauthServer.origin,
        authorization_endpoint: `${oauthServer.origin}/oauth2/authorize`,
        token_endpoint: `${oauthServer.origin}/oauth2/token`,
        response_types_supported: ["code"],
        authorization_response_iss_parameter_supported: true,
      },
    });
    oauthServer.state.nextAuthorizeError = {
      error: "access_denied",
      errorDescription: "User declined consent",
    };
    const deniedState = await deniedProvider.state();
    const deniedAuthUrl = new URL(`${oauthServer.origin}/oauth2/authorize`);
    deniedAuthUrl.searchParams.set("response_type", "code");
    deniedAuthUrl.searchParams.set("client_id", "test-fallback");
    deniedAuthUrl.searchParams.set("redirect_uri", deniedProvider.redirectUrl);
    deniedAuthUrl.searchParams.set("state", deniedState);
    deniedAuthUrl.searchParams.set("code_challenge", "dummy");
    deniedAuthUrl.searchParams.set("code_challenge_method", "S256");

    await assert.rejects(
      () => deniedProvider.redirectToAuthorization(deniedAuthUrl),
      (err) => err?.code === "access_denied" && /User declined consent/.test(err.message),
    );
  } finally {
    await blocker.close();
    await oauthServer.close();
    await fs.rm(fallbackStateDir, { recursive: true, force: true });
  }
});

test("openBrowser validates http/https URLs and uses EncodedCommand without cmd.exe on Windows", async () => {
  await assert.rejects(
    () => openBrowser("javascript:alert(1)", { stderr: new PassThrough() }),
    /Unsupported OAuth browser URL scheme/,
  );
  await assert.rejects(
    () => openBrowser("https://kaoticon.example/auth\n&whoami", { stderr: new PassThrough() }),
    /Invalid OAuth browser launch URL/,
  );

  let spawned = null;
  const fakeSpawn = (command, args) => {
    spawned = { command, args };
    return {
      once(event, cb) {
        if (event === "spawn") setImmediate(cb);
      },
      unref() {},
    };
  };

  const url = "https://kaoticon.com/account/?mcp-oauth=login&a=1&b=c'd";
  const result = await openBrowser(url, {
    platform: "win32",
    env: {},
    spawnImpl: fakeSpawn,
    stderr: new PassThrough(),
  });
  assert.equal(result.launched, true);
  assert.equal(spawned.command, "powershell.exe");
  assert.ok(!spawned.args.some((arg) => /cmd/i.test(arg)));
  const encodedIdx = spawned.args.indexOf("-EncodedCommand");
  assert.ok(encodedIdx >= 0);
  const decoded = Buffer.from(spawned.args[encodedIdx + 1], "base64").toString("utf16le");
  assert.equal(decoded, "Start-Process -FilePath 'https://kaoticon.com/account/?mcp-oauth=login&a=1&b=c%27d'");
});
