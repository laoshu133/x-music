FROM node:24-alpine AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm_config_nodedir=/usr/local npm ci

FROM node:24-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN mkdir -p public
RUN DATABASE_URL=file:/tmp/x-music-build.sqlite \
    MUSIC_DATA_DIR=/tmp/x-music-build-data \
    npm run build

FROM node:24-alpine AS runner
WORKDIR /app
RUN apk add --no-cache tzdata ffmpeg
ENV NODE_ENV=production
ENV TZ=Asia/Shanghai
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/public ./public
COPY --from=builder /app/src ./src
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/next.config.ts ./next.config.ts
COPY --from=builder /app/tsconfig.json ./tsconfig.json
ENV PORT=8098
EXPOSE 8098
CMD ["node", "scripts/start-next-standalone.mjs"]
