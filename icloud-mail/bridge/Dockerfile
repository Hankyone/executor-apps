# iCloud Mail bridge for Executor: imap-mcp-server (stdio) exposed as
# Streamable HTTP MCP by supergateway. Only reachable on the compose network.
FROM node:22-alpine
RUN npm install -g --omit=dev imap-mcp-server@2.2.0 supergateway@4.3.0 && npm cache clean --force
USER node
WORKDIR /home/node
RUN mkdir -p /home/node/.imap-mcp
EXPOSE 8000
CMD ["supergateway", "--stdio", "imap-mcp-server", "--outputTransport", "streamableHttp", "--stateful", "--sessionTimeout", "1800000", "--port", "8000", "--healthEndpoint", "/healthz"]
