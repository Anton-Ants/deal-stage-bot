FROM --platform=$BUILDPLATFORM node:24-alpine AS deps
WORKDIR /app
RUN npm install -g pnpm@12.10.1
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY docs/llm ./docs/llm
COPY src ./src
# Files may be private to their owner on the machine that builds the image.
RUN chmod -R a+rX package.json docs src
# A new named volume takes the owner of this folder.
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
# Node 24 runs TypeScript itself, there is no build step.
CMD ["node", "--max-old-space-size=160", "src/main.ts"]
