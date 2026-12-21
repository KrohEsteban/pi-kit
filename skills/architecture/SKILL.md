---
name: architecture
description: Application architecture rules for any stack — layered separation, constructor dependency injection, ports and adapters for external systems, data-access discipline, uniform contracts for nulls and errors, observability, configuration and lifecycle. Use when designing a new project, adding a module or layer, or deciding how components talk to each other.
---

# Architecture

## What I do

Prescribe the internal shape of an application: how code is split into layers,
how boundaries to databases and external services are drawn, and how data, errors
and observability behave. These rules are language-agnostic; only the syntax
changes per stack.

## When to use me

- designing a new project or a new module
- "where does this logic go?", "should this be a service or a repository?"
- reviewing layering, coupling or dependency direction.

## Layers

Dependencies point in one direction only:

```text
presentation (handler/controller/route)
        │  calls
        ▼
business (service/use-case)
        │  calls
        ▼
persistence (repository/store)
        │  calls
        ▼
model / domain (entities, value objects, DTOs)
```

- **Presentation** parses input, validates at the boundary, calls one service
  method and maps the result to a response. No business logic, no direct data
  access.
- **Business** holds the rules and orchestrates repositories and external
  clients. It is the only layer that expresses use-cases.
- **Persistence** hides the data store. The rest of the code never sees SQL,
  queries, or ORM entities.
- **Model** is data plus its invariants. Keep it free of framework concerns.

Rules:

- A layer never reaches upward or sideways. Services do not call controllers;
  repositories do not call services.
- One primary type per file; small cohesive types may share a file when the
  language or the project already does so.
- Do not create a new top-level package/folder for a single class; grow by
  feature within the existing layers.
- No abstraction until the third duplication; then centralize.

## Dependency injection

- Constructor injection only. No field injection, no service locators, no
  globals.
- Depend on interfaces/abstractions at boundaries; depend on concrete types
  internally.
- The composition root (entrypoint/bootstrap) is the only place that wires
  concrete implementations.

## Boundaries: ports and adapters

Anything outside the process is an external system: database, HTTP APIs, message
brokers, object storage, mail, auth provider, payment, clock, filesystem.

- Define a port (interface) owned by the business layer.
- Provide one adapter per environment (real, local/fake) and select it by
  configuration/profile.
- Never call an external SDK directly from business logic; wrap it in an adapter
  so it can be replaced and tested.
- Expose only what the use-case needs — do not leak vendor types across the port.

## Data access

- All persistence goes through repositories with intention-revealing methods
  (`findActiveByTenant`, `save`, `markProcessed`) — never generic `query(string)`.
- Use parameterized queries exclusively; never build SQL by string
  concatenation or interpolation.
- Select explicit columns; never use `SELECT *`. Map rows to models explicitly.
- Money uses decimal/fixed-point types, never floating point.
- Store timestamps in UTC; generate time in the application, not the database,
  unless the database owns the contract.
- If an ORM is used, keep it inside the repository; never return entities upward
  — return models.
- Transactions are owned by the service that expresses the use-case, not by the
  repository.

## Contracts

- **Nulls are resolved by the backend**: a missing string becomes `""`, a number
  `0`, a collection `[]`, a boolean `false`. The frontend trusts the contract and
  does not re-check for null.
- **Errors are uniform**: one error body shape for the whole API, carrying a
  stable machine code, a human message and a correlation id, e.g.
  `{"code": "...", "message": "...", "request_id": "..."}`. Map domain errors to
  transport errors in one place (an error handler/interceptor).
- Fail loudly. Do not swallow exceptions; if you must catch, log with context and
  rethrow a meaningful error. Never return a fake success.
- Validate inputs at the boundary; reject with a clear error before any side
  effect.
- REST: plural resource nouns, stable identifiers, explicit status codes, no
  verbs in paths.

## Observability

- Log at the boundary/top layer, not in every function. Repositories either
  return errors or log at the edge — pick one and be consistent.
- Structured logs with a correlation/request id propagated through the call
  context. Every log line in a request carries the same id.
- Never log secrets, credentials, tokens or personal data.
- Expose a health endpoint and, where meaningful, basic metrics.
- Log level is configuration, not a hardcoded constant.

## Configuration and profiles

- All configuration comes from the environment or a config file; nothing
  environment-specific is hardcoded.
- One profile per environment (local, dev, staging, prod); the code selects
  behavior by profile, never by ad-hoc `if env == ...` scattered around.
- Required configuration is validated at startup and the process fails fast when
  it is missing or malformed.
- Secrets are injected at runtime (see `security`); configuration files hold
  placeholders and locations, never values.

## Lifecycle and robustness

- Graceful shutdown: stop accepting work, drain in-flight requests, release
  resources.
- Timeouts on every external call; retries with backoff only for idempotent
  operations.
- Mutating endpoints accept an idempotency key so retries are safe.
- Bound every list endpoint and paginate before the result set can grow; a
  small catalog may return all rows only when that is an explicit, reviewed
  limit.
- Prefer statelessness; keep shared mutable state out of process memory.
- Version the API when breaking the contract.

## Rules

- Simplicity first: the smallest change that solves the problem, in the right
  layer.
- Fix the primary cause in the layer that owns it: no caller-side special case,
  cross-layer compensation or defensive fallback masking a broken contract.
  Temporary workarounds follow `conventions`.
- Prefer dynamic/derived mapping over hand-maintained parallel structures.
- Delete dead code and commented-out blocks; the VCS remembers.
- Mark intentional gaps with `@todo` plus a `@see` reference, and resolve them.
