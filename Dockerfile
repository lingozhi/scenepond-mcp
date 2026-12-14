FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json ./
RUN npm install --ignore-scripts
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    SCENEPOND_MCP_TRANSPORT=http \
    SCENEPOND_MCP_HOST=0.0.0.0 \
    SCENEPOND_MCP_PORT=8788 \
    SCENEPOND_MCP_PATH=/mcp
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
EXPOSE 8788
USER node
CMD ["node", "dist/cli.js", "--transport", "http"]
