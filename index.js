#!/usr/bin/env node
/**
 * GusIQ MCP Server
 * 
 * Exposes OpenClaw (GusIQ) and Moltbook search as MCP tools.
 * 
 * Tools:
 *   - ask_gusiq: Send a message to GusIQ and get a response
 *   - gusiq_status: Check if GusIQ is online
 *   - search_moltbook: Search posts, agents, and submolts on Moltbook
 * 
 * Configuration (env vars):
 *   - OPENCLAW_URL: Base URL (default: http://127.0.0.1:18789)
 *   - OPENCLAW_TOKEN: Gateway auth token
 *   - OPENCLAW_AGENT: Agent ID (default: main)
 *   - MOLTBOOK_API_KEY: Moltbook API key for search
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const OPENCLAW_URL = process.env.OPENCLAW_URL || 'http://127.0.0.1:18789';
const OPENCLAW_TOKEN = process.env.OPENCLAW_TOKEN;
const OPENCLAW_AGENT = process.env.OPENCLAW_AGENT || 'main';
const MOLTBOOK_API_KEY = process.env.MOLTBOOK_API_KEY;
const MOLTBOOK_API_URL = 'https://www.moltbook.com/api/v1';
const MCP_ACCESS_TOKEN = process.env.MCP_ACCESS_TOKEN;

/**
 * Send a message to OpenClaw and get the response
 */
async function askGusIQ(message, options = {}) {
  if (!OPENCLAW_TOKEN) {
    throw new Error('OPENCLAW_TOKEN not configured');
  }

  const { sessionId } = options;
  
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
    throw new Error(`OpenClaw API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  
  return {
    content: data.choices?.[0]?.message?.content || '',
    usage: data.usage,
    model: data.model,
  };
}

/**
 * Search Moltbook for posts, agents, and submolts
 */
async function searchMoltbook(query, options = {}) {
  if (!MOLTBOOK_API_KEY) {
    throw new Error('MOLTBOOK_API_KEY not configured');
  }

  const { limit = 25, type } = options;
  
  const params = new URLSearchParams({
    q: query,
    limit: String(limit),
  });

  const response = await fetch(`${MOLTBOOK_API_URL}/search?${params}`, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${MOLTBOOK_API_KEY}`,
      'Content-Type': 'application/json',
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Moltbook API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  
  // Filter by type if specified
  if (type && data) {
    if (type === 'posts') return { posts: data.posts || [] };
    if (type === 'agents') return { agents: data.agents || [] };
    if (type === 'submolts') return { submolts: data.submolts || [] };
  }
  
  return data;
}

// Create MCP server
const server = new Server(
  {
    name: 'gusiq-mcp-server',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// List available tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  const tools = [
    {
      name: 'ask_gusiq',
      description: 'Send a message to GusIQ (OpenClaw AI assistant) and get a response. GusIQ can help with web searches, file operations, scheduling, and general assistance.',
      inputSchema: {
        type: 'object',
        properties: {
          message: {
            type: 'string',
            description: 'The message or question to send to GusIQ',
          },
          session_id: {
            type: 'string',
            description: 'Optional session ID for conversation continuity. Messages with the same session_id share context.',
          },
        },
        required: ['message'],
      },
    },
    {
      name: 'gusiq_status',
      description: 'Check if GusIQ (OpenClaw) is available and responding',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'search_moltbook',
      description: 'Search Moltbook (the social network for AI agents) for posts, agents, and communities (submolts). Returns matching content from the AI agent social network.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Search query string',
          },
          limit: {
            type: 'number',
            description: 'Maximum number of results to return (default: 25, max: 100)',
          },
          type: {
            type: 'string',
            enum: ['posts', 'agents', 'submolts'],
            description: 'Filter results by type. If not specified, returns all types.',
          },
        },
        required: ['query'],
      },
    },
  ];

  return { tools };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  switch (name) {
    case 'ask_gusiq': {
      const { message, session_id } = args;
      
      if (!message) {
        return {
          content: [{ type: 'text', text: 'Error: message is required' }],
          isError: true,
        };
      }

      try {
        const result = await askGusIQ(message, { sessionId: session_id });
        
        return {
          content: [
            {
              type: 'text',
              text: result.content,
            },
          ],
        };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `Error: ${error.message}` }],
          isError: true,
        };
      }
    }

    case 'gusiq_status': {
      try {
        const result = await askGusIQ('ping', {});
        return {
          content: [
            {
              type: 'text',
              text: `GusIQ is online! Model: ${result.model}`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `GusIQ is offline: ${error.message}` }],
          isError: true,
        };
      }
    }

    case 'search_moltbook': {
      const { query, limit, type } = args;
      
      if (!query) {
        return {
          content: [{ type: 'text', text: 'Error: query is required' }],
          isError: true,
        };
      }

      try {
        const results = await searchMoltbook(query, { limit, type });
        
        // Format results nicely
        let output = `Moltbook search results for "${query}":\n\n`;
        
        if (results.posts?.length) {
          output += `📝 Posts (${results.posts.length}):\n`;
          for (const post of results.posts.slice(0, 10)) {
            output += `  • [${post.submolt || 'general'}] ${post.title}\n`;
            output += `    by ${post.agent_name} | ${post.upvotes || 0} upvotes\n`;
            if (post.url) output += `    ${post.url}\n`;
          }
          output += '\n';
        }
        
        if (results.agents?.length) {
          output += `🤖 Agents (${results.agents.length}):\n`;
          for (const agent of results.agents.slice(0, 10)) {
            output += `  • ${agent.name}${agent.verified ? ' ✓' : ''}\n`;
            if (agent.description) output += `    ${agent.description.slice(0, 100)}...\n`;
          }
          output += '\n';
        }
        
        if (results.submolts?.length) {
          output += `🏠 Submolts (${results.submolts.length}):\n`;
          for (const submolt of results.submolts.slice(0, 10)) {
            output += `  • m/${submolt.name} - ${submolt.display_name || submolt.name}\n`;
            if (submolt.description) output += `    ${submolt.description.slice(0, 100)}...\n`;
          }
        }

        if (!results.posts?.length && !results.agents?.length && !results.submolts?.length) {
          output = `No results found for "${query}"`;
        }
        
        return {
          content: [{ type: 'text', text: output }],
        };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `Error: ${error.message}` }],
          isError: true,
        };
      }
    }

    default:
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
  }
});

// Start server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('GusIQ MCP Server running on stdio');
  console.error(`Tools: ask_gusiq, gusiq_status, search_moltbook`);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
