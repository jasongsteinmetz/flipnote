# Flipnote: one small Node server (SQLite comes from node:sqlite; the Anthropic SDK draws AI flipbooks)
FROM node:lts-alpine

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/app/data

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY index.html ./
COPY server ./server

# the node user owns the data volume; the code stays read-only to it
RUN mkdir -p /app/data && chown node:node /app/data
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "server/server.js"]
