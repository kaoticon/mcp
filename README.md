<p align="center">
  <a href="https://kaoticon.com/products/lintel/">
    <img src="https://kaoticon.com/kaoticon-logo.svg" alt="Kaoticon" width="248" height="75" />
  </a>
</p>

<h1 align="center">@kaoticon/mcp</h1>

<p align="center">
  <strong>Kaoticon MCP stdio bridge for Lintel, QLens, and Portico.</strong><br />
  Post-quantum readiness, cryptographic discovery, and TLS audits directly inside AI coding agents.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@kaoticon/mcp"><img src="https://img.shields.io/npm/v/%40kaoticon%2Fmcp?color=005cff&label=npm" alt="npm version" /></a>
  <a href="https://github.com/kaoticon/mcp/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-071e50" alt="Apache-2.0 License" /></a>
  <a href="https://kaoticon.com/docs/lintel/"><img src="https://img.shields.io/badge/MCP-Streamable%20HTTP%20%2B%20Stdio-005cff" alt="MCP Transport" /></a>
</p>

---

Connects local stdio-only coding agents to Kaoticon's hosted MCP server (`https://kaoticon.com/mcp`) using either:

- **OAuth 2.1 + Passkey sign-in (default)** — opens your browser once, binds tokens to your chosen Kaoticon organization and scopes (`lintel:read`, `lintel:scan`, `portico:check`, `offline_access`), and persists credentials locally with `0600` file permissions.
- **Organization API key (`KAOTICON_API_KEY`)** — static `Bearer` authentication for CI, headless machines, or scripted runs.

Learn more and view live plans, quotas, and AI agent docs at [kaoticon.com/products/lintel/](https://kaoticon.com/products/lintel/) and [kaoticon.com/docs/](https://kaoticon.com/docs/).

---

## Quick start

Print interactive setup snippets for every supported client at any time:

```bash
npx -y @kaoticon/mcp@latest --setup-help
```

---

## Available MCP tools

| Tool | Scope | Purpose |
|---|---|---|
| `kaoticon_whoami` | Public / Org | Inspect active identity, organization, and scan quota |
| `kaoticon_list_connections` | Org | List connected GitHub installations and accessible repositories |
| `lintel_scan_repo` | Public / Org | Start or resume a **QLens** cryptographic scan on a repository |
| `lintel_get_run` | Public / Org | Poll run progress, summary findings, code excerpts, and share links |
| `lintel_run_action` | Org | Generate fixes, policy gate evaluations, offline manifests, or exports |
| `lintel_get_action_artifact` | Org | Retrieve generated remediation diffs, exports, or policy reports |
| `lintel_compare_runs` | Public / Org | Diff cryptographic readiness findings between two Lintel runs |
| `portico_check_endpoint` | Public / Org | Audit a live HTTPS endpoint for TLS 1.3 and hybrid ML-KEM readiness |

---

## Client setup

### Claude Code

Connect with your Kaoticon account (OAuth + Passkey):

```bash
claude mcp add kaoticon -- npx -y @kaoticon/mcp@latest
```

Or using an organization API key (`lnt_...`):

```bash
claude mcp add kaoticon -e KAOTICON_API_KEY=lnt_YOUR_ORG_API_KEY -- npx -y @kaoticon/mcp@latest
```

### Cursor

Add to `~/.cursor/mcp.json` or `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "kaoticon": {
      "command": "npx",
      "args": ["-y", "@kaoticon/mcp@latest"]
    }
  }
}
```

For headless / API key mode, include `"env": { "KAOTICON_API_KEY": "lnt_YOUR_ORG_API_KEY" }`.

### VS Code

Add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "kaoticon": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@kaoticon/mcp@latest"]
    }
  }
}
```

For API key mode, add `"env": { "KAOTICON_API_KEY": "lnt_YOUR_ORG_API_KEY" }`.

### Claude Desktop

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "kaoticon": {
      "command": "npx",
      "args": ["-y", "@kaoticon/mcp@latest"]
    }
  }
}
```

### Codex CLI

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.kaoticon]
command = "npx"
args = ["-y", "@kaoticon/mcp@latest"]
```

Or with an API key:

```toml
[mcp_servers.kaoticon]
command = "npx"
args = ["-y", "@kaoticon/mcp@latest"]
env = { KAOTICON_API_KEY = "lnt_YOUR_ORG_API_KEY" }
```

### Claude.ai & ChatGPT

Web and desktop connectors support Kaoticon's hosted Streamable HTTP endpoint directly with OAuth 2.1 + Passkey sign-in — no local bridge needed:

- **Connector URL:** `https://kaoticon.com/mcp`

---

## Authentication modes

### 1. OAuth mode (default)

When `KAOTICON_API_KEY` is unset:

1. The bridge discovers Kaoticon's OAuth protected resource metadata and authorization server.
2. It identifies via Kaoticon's Client ID Metadata Document (`https://kaoticon.com/oauth/clients/kaoticon-mcp.json`) with Dynamic Client Registration fallback when required.
3. A single-request HTTP callback listener starts on `127.0.0.1:38741` (falling back to an ephemeral loopback port if `38741` is busy) and opens your browser for Passkey sign-in, organization selection, and consent.
4. Tokens are persisted atomically in your OS user config directory (`env-paths("kaoticon-mcp").config`) with directory mode `0700` and file mode `0600`.
5. Expired access tokens refresh automatically via `refresh_token` without reopening the browser.

### 2. API key mode

Set `KAOTICON_API_KEY=lnt_...` to send `Authorization: Bearer <key>` directly on every request without starting an OAuth flow or opening a browser.

---

## Environment variables

| Variable | Purpose |
|---|---|
| `KAOTICON_API_KEY` | Organization API key (`lnt_...`); enables API key mode and bypasses OAuth |
| `KAOTICON_MCP_URL` | Override upstream MCP endpoint (defaults to `config.json`) |
| `KAOTICON_MCP_CLIENT_METADATA_URL` | Override OAuth Client ID Metadata Document URL (set empty string to force Dynamic Client Registration) |
| `KAOTICON_MCP_CALLBACK_PORT` | Override loopback OAuth callback port (`0` for ephemeral port) |
| `KAOTICON_MCP_STATE_DIR` | Override token storage directory |
| `KAOTICON_MCP_NO_BROWSER=1` | Print authorization URL to `stderr` without spawning a browser |
| `KAOTICON_MCP_DEBUG=1` | Enable verbose SDK diagnostics on `stderr` |

---

## CLI options

- `kaoticon-mcp` — Start the stdio MCP bridge (`stdout` carries strictly MCP JSON-RPC messages; diagnostics go to `stderr` only)
- `kaoticon-mcp --setup-help` — Print client setup snippets and exit
- `kaoticon-mcp --version` — Print package version and exit
- `kaoticon-mcp --help` — Print CLI usage and environment variables

---

## Changelog

### `0.1.2`

- Add Kaoticon branding header, tool reference table, npm keywords, and release notes on the package page.

### `0.1.0`

- Initial release of the `@kaoticon/mcp` stdio bridge supporting OAuth 2.1 + Passkey sign-in (`PKCE` + `CIMD` / `DCR`) and static `KAOTICON_API_KEY` authentication for Lintel, QLens, and Portico tools.
