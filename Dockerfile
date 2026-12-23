# Fallback container for Koyeb / Hugging Face Spaces / any Docker host.
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY mcp-server ./mcp-server
COPY web ./web
ENV PORT=8787
EXPOSE 8787
CMD ["node", "mcp-server/server.js"]
