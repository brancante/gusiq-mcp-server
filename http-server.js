#!/usr/bin/env node
/**
 * GusIQ MCP HTTP Server (Streaming)
 * 
 * HTTP wrapper for the MCP tools with SSE streaming support.
 * 
 * Endpoints:
 *   POST /ask        - Send message to GusIQ (supports streaming)
 *   GET  /status     - Check GusIQ status
 *   GET  /search     - Search Moltbook
 * 
 * All endpoints require: Authorization: Bearer <MCP_ACCESS_TOKEN>
 * 
 * For streaming: POST /ask with { "message": "...", "stream": true }
 */

import http from 'http';

const PORT = process.env.MCP_PORT || 3456;
const MCP_ACCESS_TOKEN = process.env.MCP_ACCESS_TOKEN;
const OPENCLAW_URL = process.env.OPENCLAW_URL || 'http://127.0.0.1:18789';
const OPENCLAW_TOKEN = process.env.OPENCLAW_TOKEN;
const OPENCLAW_AGENT = process.env.OPENCLAW_AGENT || 'main';
const MOLTBOOK_API_KEY = process.env.MOLTBOOK_API_KEY;
const MOLTBOOK_API_URL = 'https://www.moltbook.com/api/v1';

if (!MCP_ACCESS_TOKEN) {
  console.error('Error: MCP_ACCESS_TOKEN is required');
  process.exit(1);
}

// Auth middleware
function validateToken(req) {
  const auth = req.headers['authorization'];
  if (!auth || !auth.startsWith('Bearer ')) {
    return false;
  }
  return auth.slice(7) === MCP_ACCESS_TOKEN;
}

// Parse JSON body
async function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

// Parse URL query params
function parseQuery(url) {
  const params = new URL(url, 'http://localhost').searchParams;
  return Object.fromEntries(params);
}

// Send JSON response
function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

// Ask GusIQ (non-streaming)
async function askGusIQ(message, sessionId) {
  if (!OPENCLAW_TOKEN) {
    throw new Error('OPENCLAW_TOKEN not configured');
  }

  const requestBody = {
    model: `openclaw:${OPENCLAW_AGENT}`,
    messages: [{ role: 'user', content: message }],
    stream: false,
  };

  if (sessionId) {
    requestBody.user = sessionId;
  }

  const response = await fetch(`${OPENCLAW_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${OPENCLAW_TOKEN}`,
      'x-openclaw-agent-id': OPENCLAW_AGENT,
    },
    body: JSON.stringify(requestBody),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenClaw error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  return {
    content: data.choices?.[0]?.message?.content || '',
    model: data.model,
  };
}

// Ask GusIQ (streaming via SSE)
async function askGusIQStream(message, sessionId, res) {
  if (!OPENCLAW_TOKEN) {
    throw new Error('OPENCLAW_TOKEN not configured');
  }

  // Set SSE headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });

  const requestBody = {
    model: `openclaw:${OPENCLAW_AGENT}`,
    messages: [{ role: 'user', content: message }],
    stream: true,
  };

  if (sessionId) {
    requestBody.user = sessionId;
  }

  try {
    const response = await fetch(`${OPENCLAW_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${OPENCLAW_TOKEN}`,
        'x-openclaw-agent-id': OPENCLAW_AGENT,
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errorText = await response.text();
      res.write(`data: ${JSON.stringify({ error: `OpenClaw error (${response.status}): ${errorText}` })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let fullContent = '';

    while (true) {
      const { done, value } = await reader.read();
      
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        
        if (!trimmed || !trimmed.startsWith('data: ')) {
          continue;
        }

        const data = trimmed.slice(6);

        if (data === '[DONE]') {
          res.write(`data: ${JSON.stringify({ content: fullContent, done: true })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        try {
          const parsed = JSON.parse(data);
          const delta = parsed.choices?.[0]?.delta?.content || '';
          
          if (delta) {
            fullContent += delta;
            res.write(`data: ${JSON.stringify({ delta, content: fullContent })}\n\n`);
          }
        } catch (e) {
          // Skip unparseable lines
        }
      }
    }

    // End stream if we reach here
    res.write(`data: ${JSON.stringify({ content: fullContent, done: true })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();

  } catch (error) {
    res.write(`data: ${JSON.stringify({ error: error.message })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

// Search Moltbook
async function searchMoltbook(query, limit = 25, type = null) {
  if (!MOLTBOOK_API_KEY) {
    throw new Error('MOLTBOOK_API_KEY not configured');
  }

  const params = new URLSearchParams({ q: query, limit: String(limit) });

  const response = await fetch(`${MOLTBOOK_API_URL}/search?${params}`, {
    headers: {
      'Authorization': `Bearer ${MOLTBOOK_API_KEY}`,
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Moltbook error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  
  if (type) {
    if (type === 'posts') return { posts: data.posts || [] };
    if (type === 'agents') return { agents: data.agents || [] };
    if (type === 'submolts') return { submolts: data.submolts || [] };
  }
  
  return data;
}

// HTTP Server
const server = http.createServer(async (req, res) => {
  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Auth check
  if (!validateToken(req)) {
    sendJson(res, 401, { error: 'Unauthorized', message: 'Invalid or missing token' });
    return;
  }

  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;

  try {
    // POST /ask - Ask GusIQ (with optional streaming)
    if (path === '/ask' && req.method === 'POST') {
      const body = await parseBody(req);
      if (!body.message) {
        sendJson(res, 400, { error: 'message is required' });
        return;
      }

      // Streaming mode
      if (body.stream) {
        await askGusIQStream(body.message, body.session_id, res);
        return;
      }

      // Non-streaming mode
      const result = await askGusIQ(body.message, body.session_id);
      sendJson(res, 200, result);
      return;
    }

    // GET /status - Check status
    if (path === '/status' && req.method === 'GET') {
      try {
        const result = await askGusIQ('ping');
        sendJson(res, 200, { status: 'online', model: result.model });
      } catch (e) {
        sendJson(res, 200, { status: 'offline', error: e.message });
      }
      return;
    }

    // GET /search - Search Moltbook
    if (path === '/search' && req.method === 'GET') {
      const query = parseQuery(req.url);
      if (!query.q) {
        sendJson(res, 400, { error: 'q (query) parameter is required' });
        return;
      }
      const result = await searchMoltbook(query.q, query.limit || 25, query.type);
      sendJson(res, 200, result);
      return;
    }

    // GET / - Info
    if (path === '/' && req.method === 'GET') {
      sendJson(res, 200, {
        name: 'GusIQ MCP HTTP Server',
        version: '1.1.0',
        endpoints: {
          'POST /ask': 'Send message to GusIQ (body: { message, session_id?, stream?: boolean })',
          'GET /status': 'Check GusIQ status',
          'GET /search': 'Search Moltbook (params: q, limit?, type?)',
        },
        streaming: 'Set stream: true in POST /ask for SSE streaming',
      });
      return;
    }

    // 404
    sendJson(res, 404, { error: 'Not found' });

  } catch (error) {
    console.error('Error:', error);
    sendJson(res, 500, { error: error.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`GusIQ MCP HTTP Server v1.1.0 (streaming) running on http://0.0.0.0:${PORT}`);
  console.log('Endpoints: POST /ask (stream: true for SSE), GET /status, GET /search');
});
