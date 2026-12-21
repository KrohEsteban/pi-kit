---
name: security
description: Security baseline for projects — secret handling and scanning, dependency and image vulnerability remediation, license compliance, cryptography choices, authentication, input handling and breach response. Use when handling credentials, fixing a CVE, choosing crypto, or reviewing security-sensitive code.
---

# Security

## What I do

State the security rules and remediation playbooks that apply to every project,
independent of stack.

## When to use me

- handling secrets or configuration with credentials
- a vulnerability scan reports a CVE
- choosing hashing/encryption, auth design or input validation
- reviewing a change for security impact.

## Secrets

- A secret never appears in the repository, in logs, in chat, or in a build
  artifact. Record only **where** a secret lives and **how** to rotate it.
- Committed templates (`.env.dist`, `config.yaml.dist`, `secrets/*.dist`) contain
  no real values. Local-only placeholders are allowed when the project has
  services or secrets so tests and local runs start; deployment replaces them.
- Secrets are injected at runtime: container secrets, environment from a secret
  manager, mounted files. Never `ENV` in an image, never a default value in code.
- Restrict file permissions on secret files (owner-only).
- A secret scanner runs in CI and locally through `make lint-secrets` (fail
  closed). A pre-push hook is optional and project-specific. Prefer a gitignore
  whitelist for live/stateful repos so new files are ignored by default.
- On leak: **rotate first**, then purge if needed, then fix forward with a new
  commit. Never rewrite shared history.

## Vulnerability management (SCA + images)

- Scan application dependencies and the container image for known
  vulnerabilities, on every PR and on a schedule.
- Fail on fixable critical/high findings. The CI policy scans image tars without
  a Docker socket with Trivy (`--severity HIGH,CRITICAL --ignore-unfixed
  --exit-code 1`); the Dockerfile policy is `hadolint --failure-threshold error`.
  The scheduled run reports all HIGH/CRITICAL findings, including unfixed ones,
  without failing. A fixable finding must be fixed and is never suppressed; only
  a genuine false positive or a finding with no available fix may be suppressed,
  through an explicitly approved, expiring exception recorded in `conventions`,
  with the justification recorded at the suppression.
- **Remediation playbook:**
  1. Identify the vulnerable package, installed version and fixed version.
  2. Classify the dependency: direct, transitive, managed by a platform/BOM,
     pinned by a force, or a build plugin.
  3. Choose the **lowest applicable fix**: stay within the same major; never jump
     a major version to close a CVE. Prefer bumping the direct declaration over
     overriding platform-managed versions.
  4. Verify the target version actually exists upstream before pinning it.
  5. Apply the minimal change, regenerate the lockfile, and rebuild.
  6. Re-scan to confirm the finding is gone and no new ones appeared.
- For language-specific remediation specifics (dependency manifests, lockfiles,
  override sections, container package constraints), follow the ecosystem's
  package manager and see `docker` for OS packages.
- If no fix exists: record an explicitly approved, expiring exception per
  `conventions` with justification and an **expiry date** at the suppression,
  re-evaluate it at expiry and remove it then. A suppression is never silent or
  permanent.

## Licenses

- Minimum gate: the project has a `LICENSE`/`LICENSE.md` and every dependency
  manifest declares a non-empty license (`package.json`, `composer.json`,
  `pyproject.toml`). `UNLICENSED` and `SEE LICENSE IN LICENSE` are accepted at
  this stage.
- Full dependency allowlist audit (direct and transitive) is a later gate; add it
  when the stack's checker is wired. Until then, record it as pending rather than
  pretending it is covered.
- Forbid unlicensed, proprietary-incompatible or unknown-license dependencies
  unless explicitly approved and documented.
- Include the license file for the project itself and keep source headers
  consistent with it.

## Cryptography

- Use vetted libraries and standards; never implement your own crypto.
- Passwords: salted adaptive hashing (bcrypt/argon2/scrypt), never reversible
  encryption or plain hashes.
- Symmetric encryption: authenticated AES-equivalent in GCM mode; keys from a
  secret manager, rotated.
- Asymmetric: Ed25519 or ECDSA P-256 for signatures; if RSA is unavoidable, use
  at least 2048 bits (4096 preferred). Verify tokens asymmetrically at the
  boundary.
- Random values from a cryptographically secure source.
- TLS everywhere; no plaintext transport.

## Authentication and authorization

- Deny by default; grant least privilege.
- Authenticate at the boundary; authorize every resource access against the
  caller's identity/tenant.
- Validate and normalize tokens; never trust client-supplied identity claims
  without verification.
- Keep secrets out of tokens and URLs.

## Input and data

- Validate and bound input at the boundary (type, size, format, range).
- Parameterized queries only; never string-built SQL or shell commands.
- Encode output; guard against path traversal, SSRF and injection.
- Minimize PII; never log personal data or credentials.
- Encrypt data in transit and, where sensitive, at rest.

## Supply chain

- Commit lockfiles and build from them.
- Base images from trusted sources, pinned to a simple version tag: the most
  specific stable numeric version (see `docker`). Language dependencies are
  locked and built from the lockfile. Never ship `latest`, a bare floating
  codename, a commit-hash tag or a digest pin (`tag@sha256:…`). Record the
  resolved digest at bump time and re-scan: a digest is exact but unreadable, so
  it is an audit record, not the pin.
- Review new dependencies before adding them (see `conventions`).

## Rules

- Security decisions are explicit and documented; no security theater.
- A finding you cannot fix becomes an explicitly approved, tracked, expiring
  exception — never ignored or permanent.
- When in doubt, stop and ask the owner before weakening a control.
