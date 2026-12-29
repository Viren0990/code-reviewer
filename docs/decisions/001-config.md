# 001: API configuration lives in apps/api/.env

## Context

We had two .env files (root and apps/api) with overlapping values. Only the API
reads them; docker-compose hardcodes its own values. Two copies drift apart.

## Decision

apps/api/.env is the single source of truth for API config, validated at startup
by env.validation.ts. Each app owns its own env file. The root .env is removed.

## Alternatives considered

- Shared root .env: simpler, but mixes secrets of different apps, and a future
  frontend's public vars would sit next to backend secrets.

## Consequences

- New variables must be added to the schema AND apps/api/.env.example.
- Turbo's cache key now tracks apps/api/.env.
