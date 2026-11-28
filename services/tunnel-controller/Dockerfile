FROM node:22-alpine AS builder
WORKDIR /app

RUN apk add --no-cache python3 make g++

COPY package.json tsconfig.base.json ./
COPY packages/shared-types/package.json packages/shared-types/
COPY services/tunnel-controller/package.json services/tunnel-controller/

RUN npm install --workspace=@infrabridge/shared-types --workspace=@infrabridge/tunnel-controller

COPY packages/shared-types packages/shared-types
COPY services/tunnel-controller services/tunnel-controller

RUN npm run build --workspace=@infrabridge/shared-types \
 && npm run build --workspace=@infrabridge/tunnel-controller

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

RUN addgroup -S infrabridge && adduser -S -G infrabridge infrabridge \
 && mkdir -p /data && chown -R infrabridge:infrabridge /data

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared-types ./packages/shared-types
COPY --from=builder /app/services/tunnel-controller/dist ./services/tunnel-controller/dist
COPY --from=builder /app/services/tunnel-controller/migrations ./services/tunnel-controller/migrations
COPY --from=builder /app/services/tunnel-controller/package.json ./services/tunnel-controller/package.json

USER infrabridge
EXPOSE 3001

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3001/api/v1/health/live || exit 1

CMD ["node", "services/tunnel-controller/dist/index.js"]
