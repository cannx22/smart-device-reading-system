# SDRS — tek imaj, iki görev: web/API (varsayılan) ve işçi (command: node src/worker.js)
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=3000 \
    TZ=Europe/Istanbul

RUN apk add --no-cache tzdata wget

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY src ./src
COPY migrations ./migrations
COPY docs ./docs
# Eski sistem dökümü yükleme klasörü (docker-compose'da kalıcı birim)
RUN mkdir -p /app/imports && chown node:node /app/imports

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "src/server.js"]
