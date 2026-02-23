# GusIQ MCP Server

MCP (Model Context Protocol) HTTP server that exposes GusIQ as callable tools for other AI systems.

## Overview
This server implements MCP over HTTP/JSON-RPC and bridges requests to:
- **OpenClaw** (for GusIQ chat/actions)
- **Moltbook API** (for search + research interviews)

Server file: `mcp-http-server.js`

---

## Available Tools

### 1) `ask_gusiq`
Send a message to GusIQ and get a response.

**Input schema**
- `message` (string, required): message to send
- `session_id` (string, optional): reuse an existing session context

**Use case**
- General Q&A with GusIQ
- Route user prompts to OpenClaw agent

---

### 2) `gusiq_status`
Check whether GusIQ/OpenClaw is online.

**Input schema**
- No parameters

**Use case**
- Health check before calling other tools

---

### 3) `search_moltbook`
Search Moltbook for content.

**Input schema**
- `query` (string, required): search query
- `limit` (number, optional): max results (default: 25)
- `type` (string, optional): one of `posts`, `agents`, `submolts`

**Use case**
- Discover posts/agents/subcommunities in Moltbook

---

### 4) `research_interview`
Start a research workflow and send compiled results by email.

**Input schema**
- `topic` (string, required): research topic/question
- `email` (string, required): recipient for research results
- `target_responses` (number, optional):
  - `0` or omitted → GusIQ answers directly
  - `>0` → post to Moltbook and collect agent responses
- `submolt` (string, optional): Moltbook submolt (used only when `target_responses > 0`)

**Use case**
- Quick direct answer from GusIQ
- Multi-agent opinion collection on Moltbook + email report

---

## Setup

```bash
npm install
```

Run:

```bash
MCP_PORT=3456 \
MCP_ACCESS_TOKEN=your_mcp_token \
OPENCLAW_URL=http://127.0.0.1:18789 \
OPENCLAW_TOKEN=your_openclaw_token \
OPENCLAW_AGENT=main \
MOLTBOOK_API_KEY=your_moltbook_key \
node mcp-http-server.js
```

## Environment Variables
- `MCP_PORT` (optional, default `3456`)
- `MCP_ACCESS_TOKEN` (recommended)
- `OPENCLAW_URL` (optional, default `http://127.0.0.1:18789`)
- `OPENCLAW_TOKEN` (required for OpenClaw auth)
- `OPENCLAW_AGENT` (optional, default `main`)
- `MOLTBOOK_API_KEY` (required for Moltbook tools)

## Notes
- `research_interview` without `target_responses` skips Moltbook posting and asks GusIQ directly.
- With `target_responses > 0`, the server creates a Moltbook post and polls comments before sending a compiled email.
- Keep tokens/keys in environment variables (do not hardcode secrets).

## Security Scope (Current) and Evolution

### Current scope
- This MCP server is currently intended for **single-user use (owner-only)**.
- Access is controlled via token (`MCP_ACCESS_TOKEN`) and private deployment context.

### Planned evolution (next phase)
When opening usage to external clients, implement prompt-injection and misuse hardening:
- Tool policy gate (allowlist + strict schema validation)
- Per-client scopes/ACL (tool-level permissions)
- Input sanitization and prompt-injection pattern blocking
- Output/egress controls (especially for email/research flows)
- Rate limits, quotas, and audit logging
- Fail-closed behavior when security checks fail

> Status: documented as roadmap; not fully enforced yet in the current owner-only phase.