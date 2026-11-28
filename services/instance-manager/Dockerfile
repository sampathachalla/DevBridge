FROM node:22-alpine AS builder
WORKDIR /app

RUN apk add --no-cache python3 make g++

COPY package.json tsconfig.base.json ./
COPY packages/instance-contracts/package.json packages/instance-contracts/
COPY services/instance-manager/package.json services/instance-manager/

RUN npm install --workspace=@infrabridge/instance-contracts --workspace=@infrabridge/instance-manager

COPY packages/instance-contracts packages/instance-contracts
COPY services/instance-manager services/instance-manager

RUN npm run build --workspace=@infrabridge/instance-contracts \
 && npm run build --workspace=@infrabridge/instance-manager

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

RUN addgroup -S infrabridge && adduser -S -G infrabridge infrabridge \
 && mkdir -p /data && chown -R infrabridge:infrabridge /data

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/instance-contracts ./packages/instance-contracts
COPY --from=builder /app/services/instance-manager/dist ./services/instance-manager/dist
COPY --from=builder /app/services/instance-manager/migrations ./services/instance-manager/migrations
COPY --from=builder /app/services/instance-manager/package.json ./services/instance-manager/package.json

USER infrabridge
EXPOSE 3002

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3002/api/v1/instance-management/health || exit 1

CMD ["node", "services/instance-manager/dist/index.js"]
