FROM node:24-slim AS builder

WORKDIR /app

# Copy root workspace configuration
COPY package*.json ./

# Copy shared package
COPY shared ./shared

# Copy processor app files
COPY apps/processor/package*.json ./apps/processor/
COPY apps/processor/tsconfig*.json ./apps/processor/
COPY apps/processor/proto ./apps/processor/proto
COPY apps/processor/src ./apps/processor/src

# Install dependencies
RUN npm ci --workspace=processor --workspace=@null-void/shared

# Build shared first
RUN npm run build:shared

# Generate protos and build processor
WORKDIR /app/apps/processor
RUN npm run generate-protos
RUN npm run build

# Production stage
FROM node:24-slim

RUN apt-get update -y \
  && apt-get upgrade -y \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
COPY shared/package.json ./shared/package.json
COPY apps/processor/package*.json ./apps/processor/

RUN npm ci --omit=dev --workspace=processor --workspace=@null-void/shared \
  && rm -rf "$(npm root -g)/npm" /usr/local/bin/npm /usr/local/bin/npx

COPY --from=builder /app/shared/dist ./shared/dist

# Copy built processor
COPY --from=builder /app/apps/processor/dist ./dist

USER node

CMD ["node", "dist/index.js"]
