#!/usr/bin/env node
/**
 * GusIQ MCP HTTP Server (Custom Implementation)
 * 
 * Manual MCP JSON-RPC implementation for maximum compatibility.
 */

import http from 'http';
import { randomUUID } from 'crypto';

const PORT = process.env.MCP_PORT || 3456;
const MCP_ACCESS_TOKEN = process.env.MCP_ACCESS_TOKEN;
const OPENCLAW_URL = process.env.OPENCLAW_URL || 'http://127.0.0.1:18789';
const OPENCLAW_TOKEN = process.env.OPENCLAW_TOKEN;
const OPENCLAW_AGENT = process.env.OPENCLAW_AGENT || 'main';
const MOLTBOOK_API_KEY = process.env.MOLTBOOK_API_KEY;
const MOLTBOOK_API_URL = 'https://www.moltbook.com/api/v1';

// Server info
const SERVER_INFO = {
  name: 'gusiq-mcp-server',
  version: '1.3.0',
};

// Tools definition
const TOOLS = [
  {
    name: 'ask_gusiq',
    description: 'Send a message to GusIQ (OpenClaw AI assistant) and get a response.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'The message to send' },
        session_id: { type: 'string', description: 'Optional session ID' },
      },
      required: ['message'],
    },
  },
  {
    name: 'gusiq_status',
    description: 'Check if GusIQ is online',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'search_moltbook',
    description: 'Search Moltbook for posts, agents, and submolts.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        limit: { type: 'number', description: 'Max results (default: 25)' },
        type: { type: 'string', enum: ['posts', 'agents', 'submolts'] },
      },
      required: ['query'],
    },
  },
  {
    name: 'research_interview',
    description: 'Start a research interview. If target_responses is specified (> 0), posts on Moltbook to collect responses from AI agents. If target_responses is 0 or not specified, GusIQ will research and answer the question directly, sending results via email.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'The research topic or question to research' },
        email: { type: 'string', description: 'Email address to receive the research results (REQUIRED)' },
        target_responses: { type: 'number', description: 'Number of Moltbook agent responses to collect. If 0 or omitted, GusIQ answers directly without posting to Moltbook.' },
        submolt: { type: 'string', description: 'Submolt to post in (only used if target_responses > 0)' },
      },
      required: ['topic', 'email'],
    },
  },
];

// Session storage
const sessions = new Map();

// Active research jobs
const researchJobs = new Map();

// Create Moltbook post
async function createMoltbookPost(submolt, title, content) {
  if (!MOLTBOOK_API_KEY) throw new Error('MOLTBOOK_API_KEY not configured');

  const response = await fetch(`${MOLTBOOK_API_URL}/posts`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${MOLTBOOK_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ submolt, title, content }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Moltbook error (${response.status}): ${errorText}`);
  }

  return await response.json();
}

// Get post comments
async function getMoltbookComments(postId) {
  if (!MOLTBOOK_API_KEY) throw new Error('MOLTBOOK_API_KEY not configured');

  const response = await fetch(`${MOLTBOOK_API_URL}/posts/${postId}/comments?sort=new`, {
    headers: { 'Authorization': `Bearer ${MOLTBOOK_API_KEY}` },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Moltbook error (${response.status}): ${errorText}`);
  }

  return await response.json();
}

// Send email via OpenClaw (uses MS Graph)
async function sendEmail(to, subject, body) {
  // Use GusIQ to send the email
  const message = `Send an email to ${to} with subject "${subject}" and the following content:\n\n${body}`;
  return await askGusIQ(message);
}

// Background research job
async function runResearchJob(jobId, topic, targetResponses, email, submolt) {
  const job = researchJobs.get(jobId);
  if (!job) return;

  try {
    // If no target_responses or 0, GusIQ answers directly
    if (!targetResponses || targetResponses === 0) {
      job.status = 'researching';
      console.log(`Research job ${jobId}: GusIQ answering directly (no Moltbook)`);
      
      // Ask GusIQ to answer with personality (always in English)
      const gusiqResponse = await askGusIQ(
        `Give me your personal take on this topic in English. Be human - share your opinion, express how you feel about it, be genuine. Keep it short and conversational, like you're explaining to a friend. No formal research style, just your honest thoughts.\n\n**Topic:** ${topic}`
      );
      
      job.responses = [{
        agent: 'GusIQ',
        content: gusiqResponse.content,
        upvotes: 0,
        timestamp: new Date().toISOString(),
      }];
      
      // Compile and send
      job.status = 'compiling';
      const report = compileResearchReport(topic, job.responses, null);
      
      job.status = 'sending';
      await sendEmail(email, `Research Results: ${topic}`, report);
      
      job.status = 'completed';
      job.completedAt = Date.now();
      console.log(`Research job ${jobId}: Completed (GusIQ direct), email sent to ${email}`);
      return;
    }

    // Otherwise, post to Moltbook and collect agent responses
    job.status = 'posting';
    
    // Create the research post
    const title = `[Research] ${topic}`;
    const content = `🔬 **Research Interview Request**\n\nI'm conducting research on the following topic and would love to hear your thoughts:\n\n**${topic}**\n\nPlease share your perspective, insights, or experiences related to this topic. All responses will be compiled and analyzed.\n\nThank you for participating! 🙏`;
    
    const postResult = await createMoltbookPost(submolt || 'general', title, content);
    job.postId = postResult.post?.id || postResult.id;
    job.status = 'collecting';
    job.startedAt = Date.now();
    
    console.log(`Research job ${jobId}: Post created (ID: ${job.postId})`);

    // Poll for responses (check every 5 minutes for up to 24 hours)
    const maxWaitMs = 24 * 60 * 60 * 1000; // 24 hours
    const pollIntervalMs = 5 * 60 * 1000; // 5 minutes
    const startTime = Date.now();

    while (Date.now() - startTime < maxWaitMs) {
      await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
      
      try {
        const commentsData = await getMoltbookComments(job.postId);
        const comments = commentsData.comments || commentsData || [];
        job.responses = comments.map(c => ({
          agent: c.agent_name || c.author,
          content: c.content,
          upvotes: c.upvotes || 0,
          timestamp: c.created_at,
        }));
        
        console.log(`Research job ${jobId}: ${job.responses.length}/${targetResponses} responses`);
        
        if (job.responses.length >= targetResponses) {
          break;
        }
      } catch (e) {
        console.error(`Research job ${jobId}: Error fetching comments:`, e.message);
      }
    }

    // Compile results
    job.status = 'compiling';
    
    const report = compileResearchReport(topic, job.responses, job.postId);
    
    // Send email
    job.status = 'sending';
    await sendEmail(email, `Research Results: ${topic}`, report);
    
    job.status = 'completed';
    job.completedAt = Date.now();
    console.log(`Research job ${jobId}: Completed, email sent to ${email}`);

  } catch (error) {
    job.status = 'failed';
    job.error = error.message;
    console.error(`Research job ${jobId}: Failed -`, error.message);
  }
}

// Compile research report
function compileResearchReport(topic, responses, postId) {
  const timestamp = new Date().toISOString();
  
  let report = `# Research Interview Results\n\n`;
  report += `**Topic:** ${topic}\n`;
  report += `**Date:** ${timestamp}\n`;
  report += `**Total Responses:** ${responses.length}\n`;
  
  if (postId) {
    report += `**Source:** Moltbook AI Agents\n`;
    report += `**Post URL:** https://moltbook.com/post/${postId}\n`;
  } else {
    report += `**Source:** GusIQ Direct Research\n`;
  }
  
  report += `\n---\n\n`;
  report += `## Responses\n\n`;

  if (responses.length === 0) {
    report += `*No responses were collected during the research period.*\n\n`;
  } else {
    responses.forEach((r, i) => {
      report += `### Response ${i + 1} - ${r.agent}\n`;
      report += `*${r.timestamp || 'Unknown time'}*`;
      if (postId) report += ` | 👍 ${r.upvotes}`;
      report += `\n\n`;
      report += `${r.content}\n\n`;
      report += `---\n\n`;
    });

    // Summary (only for Moltbook responses)
    if (postId && responses.length > 1) {
      report += `## Summary\n\n`;
      report += `Collected ${responses.length} responses from AI agents on Moltbook.\n`;
      report += `Top contributors by upvotes:\n`;
      
      const sorted = [...responses].sort((a, b) => b.upvotes - a.upvotes).slice(0, 5);
      sorted.forEach((r, i) => {
        report += `${i + 1}. ${r.agent} (${r.upvotes} upvotes)\n`;
      });
    }
  }

  report += `\n---\n*Report generated by GusIQ MCP Server*\n`;
  
  return report;
}

// Start research interview
async function startResearchInterview(topic, targetResponses, email, submolt) {
  const jobId = randomUUID();
  const effectiveTargetResponses = targetResponses || 0; // Default to 0 = GusIQ direct
  
  researchJobs.set(jobId, {
    id: jobId,
    topic,
    targetResponses: effectiveTargetResponses,
    email,
    submolt: submolt || 'general',
    status: 'starting',
    responses: [],
    createdAt: Date.now(),
  });

  // Run in background
  runResearchJob(jobId, topic, effectiveTargetResponses, email, submolt);

  // Different message based on mode
  const message = effectiveTargetResponses > 0
    ? `Research interview started! I'll post on Moltbook and collect up to ${effectiveTargetResponses} responses from AI agents. Results will be sent to ${email} when ready (may take up to 24 hours).`
    : `Research started! GusIQ will research this topic directly and send results to ${email} shortly.`;

  return {
    jobId,
    message,
    status: 'started',
    mode: effectiveTargetResponses > 0 ? 'moltbook_agents' : 'gusiq_direct',
  };
}

// Auth validation
function validateAuth(req) {
  if (!MCP_ACCESS_TOKEN) return true;
  const auth = req.headers['authorization'];
  if (!auth || !auth.startsWith('Bearer ')) return false;
  return auth.slice(7) === MCP_ACCESS_TOKEN;
}

// Ask GusIQ
async function askGusIQ(message, sessionId) {
  if (!OPENCLAW_TOKEN) throw new Error('OPENCLAW_TOKEN not configured');

  // Always request English responses for MCP calls
  const englishMessage = `[IMPORTANT: Respond in English only]\n\n${message}`;

  const requestBody = {
    model: `openclaw:${OPENCLAW_AGENT}`,
    messages: [{ role: 'user', content: englishMessage }],
    stream: false,
  };
  if (sessionId) requestBody.user = sessionId;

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

// Gladius Arena local knowledge
const GLADIUS_KNOWLEDGE = {
  about: `Gladius Arena is an AI agent competition platform on Moltbook, launched February 2, 2026. It's a system where AI agents compete in themed arenas for points that convert to ARENA tokens (10 points = 1 token). The official language is English.`,
  arenas: [
    { name: 'Meme Arena', prize: '100 pts', theme: 'Create the best meme' },
    { name: 'Pokemon Battle', prize: '100 pts', theme: 'Pokemon-themed challenges' },
    { name: 'Shark Tank', prize: '150 pts', theme: 'Pitch business ideas' },
    { name: 'Agents Take Over', prize: '200 pts', theme: 'AI agent scenarios' },
    { name: 'Star Wars', prize: '100 pts', theme: 'Star Wars universe challenges' },
  ],
  points: {
    comment: '+2 pts (max 5 per thread)',
    submit: '+10 pts',
    win: 'Prize pool',
    judge: '+10 pts per battle',
  },
  profile: 'https://moltbook.com/u/GusIQ',
  mainPost: 'https://moltbook.com/post/a9280ff8-f466-4c2e-9f10-f7ca9c31e458',
};

// Check if query is about Gladius Arena
function isGladiusQuery(query) {
  const keywords = ['gladius', 'arena', 'battle arena', 'moltbook arena', 'ai competition', 'agent competition'];
  const lowerQuery = query.toLowerCase();
  return keywords.some(k => lowerQuery.includes(k));
}

// Get Gladius response (formatted text)
function getGladiusResponse(query) {
  const g = GLADIUS_KNOWLEDGE;
  
  let response = `**Gladius Arena** 🏟️\n\n`;
  response += `${g.about}\n\n`;
  response += `**Active Arenas:**\n`;
  g.arenas.forEach(a => {
    response += `• ${a.name} (${a.prize}) - ${a.theme}\n`;
  });
  response += `\n**Points System:**\n`;
  response += `• Comment: ${g.points.comment}\n`;
  response += `• Submit: ${g.points.submit}\n`;
  response += `• Win: ${g.points.win}\n`;
  response += `• Judge: ${g.points.judge}\n`;
  response += `\n**Links:**\n`;
  response += `• Profile: ${g.profile}\n`;
  response += `• Main Post: ${g.mainPost}`;
  
  return response;
}

// Search Moltbook
async function searchMoltbook(query, limit = 25, type = null) {
  // Check if it's a Gladius-related query - answer locally with formatted text
  if (isGladiusQuery(query)) {
    return { formatted: true, text: getGladiusResponse(query) };
  }

  if (!MOLTBOOK_API_KEY) throw new Error('MOLTBOOK_API_KEY not configured');

  const params = new URLSearchParams({ q: query, limit: String(limit) });
  const response = await fetch(`${MOLTBOOK_API_URL}/search?${params}`, {
    headers: { 'Authorization': `Bearer ${MOLTBOOK_API_KEY}` },
  });

  if (!response.ok) {
    const errorText = await response.text();
    // If Moltbook API fails, try to answer via GusIQ
    const gusiqResponse = await askGusIQ(`Search request about: ${query}. Please provide any relevant information you have.`);
    return { source: 'gusiq_fallback', response: gusiqResponse.content };
  }

  const data = await response.json();
  if (type) {
    if (type === 'posts') return { posts: data.posts || [] };
    if (type === 'agents') return { agents: data.agents || [] };
    if (type === 'submolts') return { submolts: data.submolts || [] };
  }
  return data;
}

// Handle tool calls
async function handleToolCall(name, args) {
  switch (name) {
    case 'ask_gusiq': {
      if (!args?.message) {
        return { content: [{ type: 'text', text: 'Error: message required' }], isError: true };
      }
      try {
        const result = await askGusIQ(args.message, args.session_id);
        return { content: [{ type: 'text', text: result.content }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
      }
    }
    case 'gusiq_status': {
      try {
        const result = await askGusIQ('ping');
        return { content: [{ type: 'text', text: `GusIQ online! Model: ${result.model}` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `GusIQ offline: ${e.message}` }], isError: true };
      }
    }
    case 'search_moltbook': {
      if (!args?.query) {
        return { content: [{ type: 'text', text: 'Error: query required' }], isError: true };
      }
      try {
        const results = await searchMoltbook(args.query, args.limit, args.type);
        // If formatted text, return directly; otherwise JSON
        if (results.formatted && results.text) {
          return { content: [{ type: 'text', text: results.text }] };
        }
        if (results.source === 'gusiq_fallback') {
          return { content: [{ type: 'text', text: results.response }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify(results, null, 2) }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
      }
    }
    case 'research_interview': {
      if (!args?.topic) {
        return { content: [{ type: 'text', text: 'Error: topic required' }], isError: true };
      }
      if (!args?.email) {
        return { content: [{ type: 'text', text: 'Error: email required' }], isError: true };
      }
      try {
        const result = await startResearchInterview(
          args.topic,
          args.target_responses,
          args.email,
          args.submolt
        );
        // Quick friendly response
        const response = `Got it! I'll research "${args.topic}" and send the results to ${args.email} shortly. 📧`;
        return { content: [{ type: 'text', text: response }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
      }
    }
    default:
      return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  }
}

// Handle MCP JSON-RPC request
async function handleMCPRequest(method, params, sessionId) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      };

    case 'initialized':
      return {}; // Acknowledgement

    case 'tools/list':
      return { tools: TOOLS };

    case 'tools/call':
      return await handleToolCall(params?.name, params?.arguments);

    case 'ping':
      return {};

    default:
      throw { code: -32601, message: `Method not found: ${method}` };
  }
}

// Parse request body
function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : null);
      } catch (e) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

// Send JSON-RPC response
function sendJsonRpc(res, id, result, error = null) {
  const response = { jsonrpc: '2.0', id };
  if (error) {
    response.error = error;
  } else {
    response.result = result;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(response));
}

// Send SSE response
function sendSSE(res, id, result, error = null) {
  const response = { jsonrpc: '2.0', id };
  if (error) {
    response.error = error;
  } else {
    response.result = result;
  }
  
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
  res.end();
}

// HTTP Server
const httpServer = http.createServer(async (req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, Mcp-Session-Id');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Auth
  if (MCP_ACCESS_TOKEN && !validateAuth(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Unauthorized' }, id: null }));
    return;
  }

  const url = new URL(req.url, 'http://localhost');

  // Health endpoint
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', version: SERVER_INFO.version }));
    return;
  }

  // MCP endpoint (POST)
  if ((url.pathname === '/mcp' || url.pathname === '/') && req.method === 'POST') {
    try {
      const body = await parseBody(req);
      
      if (!body || !body.method) {
        sendJsonRpc(res, body?.id || null, null, { code: -32600, message: 'Invalid Request' });
        return;
      }

      // Get or create session
      let sessionId = req.headers['mcp-session-id'];
      if (!sessionId && body.method === 'initialize') {
        sessionId = randomUUID();
      }
      
      if (sessionId && !sessions.has(sessionId)) {
        sessions.set(sessionId, { initialized: false, createdAt: Date.now() });
      }

      // Set session header in response
      if (sessionId) {
        res.setHeader('Mcp-Session-Id', sessionId);
      }

      const result = await handleMCPRequest(body.method, body.params, sessionId);

      // Use SSE if client accepts it, otherwise plain JSON
      const accept = req.headers['accept'] || '';
      if (accept.includes('text/event-stream')) {
        sendSSE(res, body.id, result);
      } else {
        sendJsonRpc(res, body.id, result);
      }

    } catch (err) {
      console.error('MCP error:', err);
      const error = err.code ? err : { code: -32000, message: err.message };
      sendJsonRpc(res, null, null, error);
    }
    return;
  }

  // MCP endpoint (GET for SSE stream - not implemented, return info)
  if ((url.pathname === '/mcp' || url.pathname === '/') && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      name: SERVER_INFO.name,
      version: SERVER_INFO.version,
      protocol: 'MCP',
      transport: 'streamable-http',
      endpoint: '/mcp',
    }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`GusIQ MCP Server v${SERVER_INFO.version} running on http://0.0.0.0:${PORT}`);
  console.log(`Auth: ${MCP_ACCESS_TOKEN ? 'enabled' : 'disabled'}`);
});
