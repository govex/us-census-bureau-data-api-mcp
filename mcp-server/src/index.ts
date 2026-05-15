const enableDebugLogs = process.env.DEBUG_LOGS === 'true'

if (!enableDebugLogs) {
  console.log = () => {}
  console.info = () => {}
  console.warn = () => {}
}

import http from 'http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { MCPServer } from './server.js'

import { FetchAggregateDataTool } from './tools/fetch-aggregate-data.tool.js'
import { FetchDatasetGeographyTool } from './tools/fetch-dataset-geography.tool.js'
import { ListDatasetsTool } from './tools/list-datasets.tool.js'
import { ResolveGeographyFipsTool } from './tools/resolve-geography-fips.tool.js'
import { SearchDataTablesTool } from './tools/search-data-tables.tool.js'

import { PopulationPrompt } from './prompts/population.prompt.js'

const PORT = parseInt(process.env.PORT || '3000', 10)
const API_KEY = process.env.MCP_API_KEY

function createMCPServer() {
  const mcpServer = new MCPServer('census-api', '0.1.0')
  mcpServer.registerPrompt(new PopulationPrompt())
  mcpServer.registerTool(new FetchAggregateDataTool())
  mcpServer.registerTool(new FetchDatasetGeographyTool())
  mcpServer.registerTool(new ListDatasetsTool())
  mcpServer.registerTool(new ResolveGeographyFipsTool())
  mcpServer.registerTool(new SearchDataTablesTool())
  return mcpServer
}

const httpServer = http.createServer(async (req, res) => {
  // Simple API key check - if MCP_API_KEY is set, require it
  if (API_KEY) {
    const authHeader = req.headers['authorization']
    const token = authHeader?.replace('Bearer ', '')
    if (token !== API_KEY) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
  }

  // Health check endpoint - used by the load balancer
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'ok' }))
    return
  }

  // MCP endpoint
  if (req.url === '/mcp') {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless - new session per request
    })

    res.on('close', () => {
      transport.close()
    })

    const mcpServer = createMCPServer()
    await mcpServer.connect(transport)
    await transport.handleRequest(req, res)
    return
  }

  res.writeHead(404)
  res.end('Not found')
})

httpServer.listen(PORT, () => {
  process.stderr.write(`Census MCP server listening on port ${PORT}\n`)
})
