# Stage 1: Build stage
FROM node:24.22.1-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY bot.ts ./
# Bundle everything (including npm dependencies) into dist/bot.js
RUN npx esbuild bot.ts --bundle --platform=node --target=node24 --outfile=dist/bot.js

# Stage 2: Runner stage
FROM node:24.22.1-alpine AS runner
WORKDIR /app
# We only need the bundled JS file - no node_modules required!
COPY --from=builder /app/dist/bot.js ./dist/bot.js
RUN mkdir -p data

CMD ["node", "dist/bot.js"]

