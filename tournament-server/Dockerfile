# Built from the repository root: the server shares the darts engine with the app.
FROM node:24-alpine AS build
WORKDIR /app
RUN npm install -g pnpm@9.12.2
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY src/lib ./src/lib
COPY tournament-server ./tournament-server
RUN pnpm tournament:build

FROM node:24-alpine
WORKDIR /app
COPY --from=build /app/tournament-server/dist/main.mjs ./
RUN mkdir /data && chown node:node /data
USER node
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8790 DATA_DIR=/data
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8790/health || exit 1
CMD ["node", "main.mjs"]
