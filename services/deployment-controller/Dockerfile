FROM node:22-alpine AS builder
WORKDIR /app

RUN apk add --no-cache python3 make g++

COPY package.json tsconfig.base.json ./
COPY packages/shared-types/package.json packages/shared-types/
COPY packages/config-validator/package.json packages/config-validator/
COPY packages/instance-contracts/package.json packages/instance-contracts/
COPY services/deployment-controller/package.json services/deployment-controller/

RUN npm install --workspace=@infrabridge/shared-types --workspace=@infrabridge/config-validator --workspace=@infrabridge/instance-contracts --workspace=@infrabridge/deployment-controller

COPY packages/shared-types packages/shared-types
COPY packages/config-validator packages/config-validator
COPY packages/instance-contracts packages/instance-contracts
COPY schemas schemas
COPY services/deployment-controller services/deployment-controller

RUN npm run build --workspace=@infrabridge/shared-types \
 && npm run build --workspace=@infrabridge/config-validator \
 && npm run build --workspace=@infrabridge/instance-contracts \
 && npm run build --workspace=@infrabridge/deployment-controller

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

RUN addgroup -S infrabridge && adduser -S -G infrabridge infrabridge \
 && mkdir -p /data && chown -R infrabridge:infrabridge /data

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared-types ./packages/shared-types
COPY --from=builder /app/packages/config-validator ./packages/config-validator
COPY --from=builder /app/packages/instance-contracts ./packages/instance-contracts
COPY --from=builder /app/schemas ./schemas
COPY --from=builder /app/services/deployment-controller/dist ./services/deployment-controller/dist
COPY --from=builder /app/services/deployment-controller/migrations ./services/deployment-controller/migrations
COPY --from=builder /app/services/deployment-controller/package.json ./services/deployment-controller/package.json

USER infrabridge
EXPOSE 3003

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3003/api/v1/deployment-management/health || exit 1

CMD ["node", "services/deployment-controller/dist/index.js"]
