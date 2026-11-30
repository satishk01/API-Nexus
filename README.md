<div align="center">

<img src="apinexus-logo.png" alt="APINexus" width="480"/>

# APINexus

**A professional, local-first API workbench for development, testing, security, and MCP evaluation.**

[![Version](https://img.shields.io/badge/version-1.3.0-blue.svg)]()
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)]()
[![Electron](https://img.shields.io/badge/Electron-45-47848F.svg)]()
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

</div>

---

## Overview

APINexus is a desktop API client — think Postman, but running entirely on your own machine with no account, no cloud sync, and no telemetry. It combines a full HTTP/REST, GraphQL, and WebSocket client with regression testing, data-driven collection runs, performance/load testing, OWASP Top 10 security scanning, local mock servers, cloud API discovery, and a complete Model Context Protocol (MCP) testing toolkit.

Everything is local-first: collections, history, environments, and credentials live on your disk, secrets are encrypted with the operating system's credential store, and no data leaves your machine except the API calls you deliberately make and the cloud/LLM endpoints you explicitly configure.

## Features

### API Client
- All HTTP methods with multi-tab workspace
- Query parameter, header, and cookie editors with per-row enable/disable
- Seven body types: JSON, GraphQL, form-urlencoded, form-data (multipart file upload), binary, raw text, and none
- Four auth schemes — Bearer, Basic, API Key, OAuth 2.0 — plus environment variables with `{{var}}` substitution
- Pre-request and test scripts with a `pm.*`-compatible API, response variable extraction, and a request interceptor

### GraphQL
- Dedicated query and variables editors, GET & POST transports
- Persisted queries (APQ), request batching, multipart file upload
- Subscriptions over WebSocket and a schema introspection explorer

### WebSocket
- Connect to `ws://` and `wss://` endpoints
- Send/receive messages with a live message log

### Testing & Automation
- **Response baselines** — capture an expected response, then diff future runs field-by-field with wildcard ignores
- **Regression sweeps** — replay a whole collection against its baselines with a pass/fail report
- **Collection Runner** — data-driven runs from CSV or JSON files with per-iteration results and PDF export
- **Performance/load testing** — virtual-user profiles (Fixed, Ramp Up, Spike, Peak), live charts, percentile metrics (p90/p95/p99), error classification, PDF report

### Security Scanning
- **OWASP API Top 10** — 23 built-in checks across all ten categories: BOLA/IDOR, security headers, SQLi/NoSQLi/command injection/XSS/path traversal, mass assignment, CORS misconfiguration, verb tampering, version disclosure, auth failures, deserialization, and SSRF
- Per-endpoint findings with severity badges, probe evidence, and remediation guidance — exportable as a professional PDF report

### Mock Servers
- Local mock server per collection — editable routes, response status/body, artificial delay, live hit log
- Binds to `127.0.0.1` only; nothing is exposed to the network

### Cloud Discovery (read-only)
- **Azure API Management** and **AWS API Gateway** discovery — import APIs straight into collections

> ⚠️ **Not yet validated:** the Azure APIM and AWS API Gateway discovery features have **not been validated end-to-end** against real cloud accounts. They are an open item pending validation and possible fixes — **avoid relying on them for now.** Everything else in this document is tested and working.

### MCP Testing Toolkit
- **MCP Inspector** — launches the official `@modelcontextprotocol/inspector` against any MCP server (stdio or remote HTTP/SSE)
- **Conformance + audit** — protocol validation and security checks powered by `mcp-testbench`
- **Agent evaluation** — LLM-as-judge scoring via DeepEval/MCPLab with pluggable judge credentials (AWS Bedrock, OpenAI, Azure, Anthropic, Gemini, Vertex, Ollama)

### Interchange & Generation
- **Import** — APINexus, Postman 2.x, OpenAPI 3.x / Swagger 2.0 (JSON & YAML), cURL
- **Export** — APINexus JSON, diffable YAML collections, OpenAPI spec, JMeter `.jmx` test plans
- **Generate** — code snippets in **18 languages / 29 variants** (cURL, raw HTTP, JavaScript, Node.js, TypeScript, Python, Java, Kotlin, C#, Go, PHP, Ruby, Swift, PowerShell, Rust, Dart, C, R), client SDKs, `llms.txt` agent docs, MCP server scaffolding. Multipart form-data and binary bodies generate correct upload code; all headers and auth schemes (Bearer/Basic/API-Key/OAuth2) export, and a `WARNING:` comment is emitted if auth is configured-but-empty or `{{variables}}` are unresolved — so generated code is never silently incomplete

## Installation

Prebuilt Windows packages are in the [`release/`](release/) folder after a build:

| Package | Best for | Notes |
|---|---|---|
| `APINexus-Setup-x.y.z.exe` | Most users | Installs to Program Files, Start Menu + Desktop shortcuts, Add/Remove Programs entry |
| `APINexus-Portable-x.y.z.exe` | USB sticks / no-install | Single file — extracts to temp on each launch (slower startup) |
| `APINexus-x.y.z-win.zip` | No-install alternative | Extract once, run `APINexus.exe` — fast launches without installing |

No prerequisites on end-user machines — the runtime is fully bundled.

## Run from Source

Requires **Node.js 18+**:

```bash
npm install
npm start          # run the app
npm run dev        # run with DevTools open
```

## Build Installers

```bash
npm run dist:win        # Windows: NSIS installer + portable + zip → release/
npm run dist:portable   # Windows portable exe only
npm run dist            # Current-OS targets (.dmg / AppImage)
```

### Windows build scripts

Two convenience `.bat` wrappers are included for building on Windows without memorizing npm commands. Both verify Node.js is installed, run `npm install` if `node_modules` is missing, and clear the stale `winCodeSign` electron-builder cache — the usual cause of the symlink/privilege build error on Windows.

| Script | Runs | Produces |
|---|---|---|
| `build-installer.bat` | `npm run dist:win` | `APINexus-Setup-x.y.z.exe` (installer) + `APINexus-Portable-x.y.z.exe` + `APINexus-x.y.z-win.zip` — the full release set |
| `build-exe.bat` | `npm run dist:portable` | `APINexus-Portable-x.y.z.exe` only — faster, and works without Windows Developer Mode or an admin terminal |

If `build-installer.bat` fails with a `winCodeSign` / symlink error, enable **Windows Developer Mode** (Settings → Developer settings) or run it from an **Administrator** terminal — the NSIS installer needs symlink privileges that the portable target does not.

## Project Layout

```
├── src/
│   ├── main/            # Electron main process — IPC, HTTP engine, storage,
│   │                    # MCP testing, eval judges, auto-updater
│   └── renderer/        # UI — workspace, modals, OWASP scanner, charts
├── build/               # Platform icons + splash assets
├── demo/                # Sample MCP servers & eval fixtures (dev only)
├── scripts/             # Brand asset generators (dev only)
├── package.json         # electron-builder config lives here
└── LICENSE              # MIT license — see below
```

## Privacy & Security

- **Local-first** — collections, environments, history, and settings live in `store.json` under your user-data directory. Nothing syncs to a server.
- **Encrypted secrets** — credentials are encrypted at rest via Electron `safeStorage` (Windows DPAPI).
- **Isolated renderer** — `contextIsolation` on, `nodeIntegration` off, strict Content-Security-Policy.
- **No telemetry** — the app phones home only for the update check you can ignore; there is no analytics.
- Scan and load-test features are for **systems you own or are authorized to test** — see the license.

## Documentation

A full user guide ships inside the app: **Help → User Guide** (also available as `APINexus-User-Guide.docx`).

## License

**MIT — see [LICENSE](LICENSE).**

Free to use, copy, modify, and distribute for personal and commercial purposes.

© 2026 APINexus. All rights reserved.
