FROM node:24-slim AS builder

WORKDIR /app

RUN apt-get update -y \
  && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends openssl wget \
  && rm -rf /var/lib/apt/lists/*

COPY package*.json ./

COPY shared ./shared

COPY apps/server/package*.json ./apps/server/
COPY apps/server/tsconfig*.json ./apps/server/
COPY apps/server/prisma ./apps/server/prisma
COPY apps/server/prisma.config.ts ./apps/server/
COPY apps/server/proto ./apps/server/proto
COPY apps/server/src ./apps/server/src

RUN npm ci --workspace=server --workspace=@null-void/shared

RUN npm run build:shared

WORKDIR /app/apps/server
RUN npx prisma generate
RUN npm run generate-protos
RUN npm run build

FROM node:24-slim

WORKDIR /app

RUN apt-get update -y \
  && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends wget \
  && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
COPY apps/server/package*.json ./apps/server/
COPY shared/package*.json ./shared/

RUN npm ci --omit=dev --workspace=server --workspace=@null-void/shared \
  && rm -rf "$(npm root -g)/npm" /usr/local/bin/npm /usr/local/bin/npx

COPY --from=builder /app/shared/dist ./shared/dist

# Copy built server
COPY --from=builder /app/apps/server/dist ./dist

USER node

EXPOSE 3000

CMD ["node", "dist/src/main.js"]
