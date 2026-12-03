# Production image for the Universal Database Migrator (x86_64 + arm64)
FROM node:20-bookworm AS base

# Pinned so a build is reproducible and cannot silently pick up a breaking CLI release.
ARG SUPABASE_CLI_VERSION=3.5.0

# PostgreSQL 17 client: pg_dump/pg_dumpall/psql. The migrator sanitises 17→15/16 dumps
# (transaction_timeout and \restrict are stripped when the target is older).
RUN apt-get update && apt-get install -y --no-install-recommends \
        curl ca-certificates gnupg lsb-release default-mysql-client sqlite3 git zip \
    && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | gpg --dearmor -o /usr/share/keyrings/pgdg.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/pgdg.gpg] http://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install -y --no-install-recommends postgresql-client-17 \
    && rm -rf /var/lib/apt/lists/* \
    && ln -sf /usr/lib/postgresql/17/bin/pg_dump /usr/local/bin/pg_dump \
    && ln -sf /usr/lib/postgresql/17/bin/pg_dumpall /usr/local/bin/pg_dumpall \
    && ln -sf /usr/lib/postgresql/17/bin/psql /usr/local/bin/psql \
    && pg_dump --version

# Supabase CLI, version-pinned (was releases/latest).
RUN ARCH=$(uname -m) && \
    if [ "$ARCH" = "x86_64" ]; then SUPA_ARCH="amd64"; else SUPA_ARCH="arm64"; fi && \
    curl -fsSL "https://github.com/supabase/cli/releases/download/v${SUPABASE_CLI_VERSION}/supabase_linux_${SUPA_ARCH}.tar.gz" -o /tmp/supabase.tar.gz && \
    tar -xzf /tmp/supabase.tar.gz -C /usr/local/bin && \
    rm /tmp/supabase.tar.gz && \
    chmod +x /usr/local/bin/supabase && \
    supabase --version

WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci

FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next ./.next
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json

USER nextjs
EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# UDM_ADMIN_TOKEN (or UDM_BASIC_USER/UDM_BASIC_PASS) MUST be provided at runtime:
# the middleware fails closed with HTTP 503 when no credential is configured.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:3000/api/check-dependencies').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "start"]
