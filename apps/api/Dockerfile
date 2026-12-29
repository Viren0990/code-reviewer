# Build context: the repo root (npm workspaces share one lockfile there).
#   docker build -f apps/api/Dockerfile .

# ---- build: install everything, generate the Prisma client, compile ----
# Debian, not Alpine: onnxruntime (the embedding model) ships glibc binaries.
FROM node:24-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
# --ignore-scripts: the tree-sitter grammar packages try to compile native bindings
# (needs Python and a C compiler); we only load their prebuilt .wasm files.
RUN npm ci --workspace=api --include-workspace-root --ignore-scripts
COPY apps/api apps/api
WORKDIR /app/apps/api
# prisma generate only needs a URL that parses; the real one comes at run time.
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build npx prisma generate \
    && npm run build

# ---- migrate: the build stage keeps the Prisma CLI; run once before the API ----
FROM build AS migrate
CMD ["npx", "prisma", "migrate", "deploy"]

# ---- runtime: compiled code and production dependencies only ----
FROM node:24-slim AS runtime
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/apps/api/package.json apps/api/
RUN npm ci --workspace=api --include-workspace-root --omit=dev --ignore-scripts && npm cache clean --force
# The generated Prisma client lives in node_modules; copy it over the fresh install.
COPY --from=build /app/node_modules/.prisma /app/node_modules/.prisma
COPY --from=build /app/apps/api/dist apps/api/dist
WORKDIR /app/apps/api
# transformers.js downloads models (embeddings, tokenizer) on first use into its own
# package folder; it must be writable by `node`, and a volume keeps it across restarts.
RUN mkdir -p /app/node_modules/@huggingface/transformers/.cache \
    && chown -R node:node /app/node_modules/@huggingface/transformers/.cache
USER node
EXPOSE 3001
CMD ["node", "dist/src/main.js"]
