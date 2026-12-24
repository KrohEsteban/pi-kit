# Project entrypoint. All checks run inside the `cli` service.
SHELL := /bin/bash
.DEFAULT_GOAL := help

ENV_FILE := .docker/.env
ENV_TEMPLATE := .docker/.env.dist
COMPOSE := docker compose -f .docker/compose.yaml

MARKDOWN_PATHS ?= $(shell git ls-files '*.md')
YAML_PATHS ?= $(shell git ls-files '*.yml' '*.yaml' '*.yml.dist')
JSON_PATHS ?= $(shell git ls-files '*.json' '*.jsonc' '*.webmanifest')
DOCKERFILE_PATHS ?= $(shell git ls-files '*Dockerfile*')
SHELL_PATHS ?= $(shell git ls-files '*.sh' '*.bash')
JS_PATHS ?= $(shell git ls-files '*.js' '*.mjs' '*.jsx' '*.ts' '*.tsx')
SPELL_PATHS ?= $(shell git ls-files '*.md' '*.ts' '*.js' '*.mjs' '*.yml' '*.yaml' '*.json' '*.webmanifest')
CSPELL_CONFIG ?= .cspell/cspell.json

help: ## Show this help.
	@grep -hE '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) \
		| sort \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-24s\033[0m %s\n", $$1, $$2}'
.PHONY: help

setup: ## Create .docker/.env from the local placeholder template with mode 600; replace placeholders in production.
	@test -f "$(ENV_TEMPLATE)" || { echo "error: missing $(ENV_TEMPLATE)"; exit 1; }
	@if [ ! -f "$(ENV_FILE)" ]; then install -m 600 "$(ENV_TEMPLATE)" "$(ENV_FILE)"; fi
	@chmod 600 "$(ENV_FILE)"
.PHONY: setup

lint-pr: ## Validate pull request metadata from the environment.
	@set -euo pipefail; \
	: "$${PR_TITLE:?PR_TITLE is required}"; \
	: "$${HEAD_REF:?HEAD_REF is required}"; \
	: "$${BASE_REF:?BASE_REF is required}"; \
	: "$${BASE_SHA:?BASE_SHA is required}"; \
	status=0; \
	if [ "$$BASE_REF" != "main" ]; then \
		echo "::error::pull requests must target main (got '$$BASE_REF')"; status=1; \
	fi; \
	subject="$$(git log -1 --format=%s)"; \
	if [ "$$PR_TITLE" != "$$subject" ]; then \
		echo "::error::the title must equal the head commit subject"; \
		echo "title:   $$PR_TITLE"; \
		echo "subject: $$subject"; \
		status=1; \
	fi; \
	types='FEAT|FIX|DOCS|REFACTOR|TEST|CHORE|CI|BUILD|PERF|SECURITY|REVERT'; \
	re="^\[($$types)(\([a-z0-9._-]+\))?!?\] [A-Z]"; \
	if ! printf '%s\n' "$$subject" | grep -qE "$$re"; then \
		echo "::error::the subject must match '[TYPE] Imperative summary'"; status=1; \
	fi; \
	case "$$subject" in *.) echo "::error::the subject must not end with a period"; status=1 ;; esac; \
	branch_re='^(feat|fix|docs|refactor|test|chore|ci|build|perf|security|revert)/[a-z0-9._-]+$$'; \
	if ! printf '%s\n' "$$HEAD_REF" | grep -qE "$$branch_re"; then \
		echo "::error::the branch must match '<type>/<short-slug>'"; status=1; \
	fi; \
	if ! git cat-file -e "$$BASE_SHA^{commit}" 2>/dev/null; then \
		echo "::error::the base commit is not available; rebase onto $$BASE_REF"; status=1; \
	elif ! git merge-base --is-ancestor "$$BASE_SHA" HEAD; then \
		echo "::error::the branch is behind $$BASE_REF; rebase onto it"; status=1; \
	else \
		commits=$$(git rev-list --count "$$BASE_SHA..HEAD"); \
		if [ "$$commits" -ne 1 ]; then \
			echo "::error::the pull request must contain exactly one commit (found $$commits)"; status=1; \
		fi; \
	fi; \
	exit $$status
.PHONY: lint-pr

deps: ## Install dependencies from the lockfile.
	@npm ci --no-fund --no-audit --ignore-scripts
.PHONY: deps

test: deps ## Run unit tests with a coverage floor.
	@npm test
.PHONY: test

test-integration: deps ## Run the integration tests.
	@npm run test:integration
.PHONY: test-integration

test-e2e: build ## Run browser E2E tests in the Playwright container.
	@npm run test:e2e
.PHONY: test-e2e

build: deps ## Build the engine and the Astro application.
	@npm run build
.PHONY: build

CHECK_TARGETS ?= lint-file-hygiene lint-markdown lint-yaml lint-json lint-actions lint-shell lint-dockerfile lint-licenses lint-js lint-secrets lint-skills lint-tracked-env spellcheck test

check: ## Run the container-local checks.
	@[ -f /.dockerenv ] || { \
		echo "error: run the checks inside the cli container:"; \
		echo "  docker compose -f .docker/compose.yaml run --rm cli make check"; \
		exit 1; \
	}
	@$(MAKE) --no-print-directory -k $(CHECK_TARGETS)
.PHONY: check

lint-file-hygiene: ## Check EOF, LF, whitespace, names and modes.
	@$(MAKE) --no-print-directory -k \
		lint-eof lint-lf lint-whitespace lint-filenames lint-file-modes
.PHONY: lint-file-hygiene

lint-eof: ## Check final newlines.
	@$(MAKE) --no-print-directory text-check CHECK=eof
.PHONY: lint-eof

lint-lf: ## Check LF line endings.
	@$(MAKE) --no-print-directory text-check CHECK=lf
.PHONY: lint-lf

lint-whitespace: ## Check trailing whitespace outside Markdown.
	@$(MAKE) --no-print-directory text-check CHECK=whitespace
.PHONY: lint-whitespace

text-check:
	@set -eu; \
	case "$(CHECK)" in eof|lf|whitespace) ;; *) echo "error: invalid CHECK" >&2; exit 2 ;; esac; \
	status=0; \
	list="$$(mktemp)"; \
	trap 'rm -f "$$list"' EXIT; \
	git ls-files -- \
		'*.md' '*.yml' '*.yaml' '*.yml.dist' '*.json' '*.jsonc' '*.webmanifest' '*.ts' '*.mjs' '*.js' \
		'*.css' '*.astro' '*.sh' '*.service' '*.env.dist' 'Makefile' '*Dockerfile' \
		'LICENSE' '.editorconfig' '.gitignore' '.gitattributes' '.dockerignore' \
		| grep -vxF 'package-lock.json' > "$$list"; \
	while IFS= read -r file; do \
		[ -n "$$file" ] || continue; \
		case "$(CHECK)" in \
			eof) \
				if [ -s "$$file" ] && [ -n "$$(tail -c 1 "$$file")" ]; then \
					echo "::error file=$$file::missing final newline"; status=1; \
				elif [ -s "$$file" ] && [ "$$(tail -c 2 "$$file" | od -An -tx1 | tr -d ' \n')" = "0a0a" ]; then \
					echo "::error file=$$file::multiple final newlines"; status=1; \
				fi ;; \
			lf) \
				if LC_ALL=C grep -q "$$(printf '\r')" "$$file"; then \
					echo "::error file=$$file::CRLF line ending"; status=1; \
				fi ;; \
			whitespace) \
				case "$$file" in \
					*.md) ;; \
					*) if grep -nI -E '[[:blank:]]+$$' "$$file"; then \
						echo "::error file=$$file::trailing whitespace"; status=1; \
					fi ;; \
				esac ;; \
		esac; \
	done < "$$list"; \
	exit $$status
.PHONY: text-check

lint-filenames: ## Check lowercase file names with documented exceptions.
	@set -eu; \
	status=0; \
	while IFS= read -r path; do \
		[ -n "$$path" ] || continue; \
		base="$${path##*/}"; \
		case "$$base" in \
			Makefile|Dockerfile|Dockerfile.*|LICENSE|LICENSE.md|README.md|AGENTS.md|SKILL.md|CHANGELOG.md|CONTRIBUTING.md|CODEOWNERS|pull_request_template.md) continue ;; \
		esac; \
		if printf '%s' "$$path" | grep -qE '[^a-z0-9._/\[\]-]'; then \
			echo "::error file=$$path::invalid file name (use lowercase [a-z0-9._-])"; \
			status=1; \
		fi; \
	done < <(git ls-files); \
	exit $$status
.PHONY: lint-filenames

lint-file-modes: ## Check file modes (executables only for scripts).
	@set -eu; \
	status=0; \
	while read -r mode sha stage file; do \
		[ -n "$$file" ] || continue; \
		case "$$mode" in \
			100644) ;; \
			100755) case "$$file" in *.sh|*.bash|bin/pi-kit.mjs) ;; *) echo "::error file=$$file::unexpected executable mode"; status=1 ;; esac ;; \
			120000) ;; \
			*) echo "::error file=$$file::unsupported file mode $$mode"; status=1 ;; \
		esac; \
	done < <(git ls-files --stage); \
	exit $$status
.PHONY: lint-file-modes

lint-markdown: ## Lint Markdown files.
	@markdownlint-cli2 $(MARKDOWN_PATHS)
.PHONY: lint-markdown

lint-yaml: ## Lint YAML files.
	@yamllint $(YAML_PATHS)
.PHONY: lint-yaml

lint-json: ## Lint JSON files.
	@set -eu; \
	if [ -z "$(JSON_PATHS)" ]; then echo 'No JSON files.'; exit 0; fi; \
	for file in $(JSON_PATHS); do jq empty "$$file" || exit 1; done
.PHONY: lint-json

lint-actions: ## Lint GitHub Actions workflows.
	@set -eu; \
	if [ ! -d .github/workflows ]; then echo 'No GitHub Actions workflows.'; exit 0; fi; \
	actionlint
.PHONY: lint-actions

lint-shell: ## Lint shell scripts with shellcheck.
	@set -eu; \
	paths="$(SHELL_PATHS)"; \
	if [ -z "$$paths" ]; then echo 'No shell scripts.'; exit 0; fi; \
	shellcheck $$paths
.PHONY: lint-shell

lint-dockerfile: ## Lint Dockerfiles with hadolint.
	@set -eu; \
	if [ -z "$(DOCKERFILE_PATHS)" ]; then echo 'No Dockerfiles.'; exit 0; fi; \
	config=''; \
	if [ -f .docker/.hadolint.yaml ]; then config='--config .docker/.hadolint.yaml'; fi; \
	hadolint $$config --failure-threshold error $(DOCKERFILE_PATHS)
.PHONY: lint-dockerfile

lint-image: ## Scan image tars in SCAN_TARS with Trivy.
	@set -eu; \
	if [ -z "$${SCAN_TARS:-}" ]; then \
		echo 'error: SCAN_TARS is required; the security leaf passes the image tars.' >&2; \
		exit 2; \
	fi; \
	status=0; \
	config=''; \
	if [ -f .docker/.trivy.yaml ]; then config='--config .docker/.trivy.yaml'; fi; \
	report="$${SECURITY_REPORT:-false}"; \
	if [ "$$report" = 'true' ]; then fail_args='--exit-code 0'; \
	else fail_args='--ignore-unfixed --exit-code 1'; fi; \
	for tar in $${SCAN_TARS}; do \
		echo "Scanning $$tar"; \
		trivy image --input "$$tar" --severity HIGH,CRITICAL \
			--no-progress $$config $$fail_args || status=1; \
	done; \
	exit $$status
.PHONY: lint-image

lint-secrets: ## Scan the working tree for committed secrets.
	@set -eu; \
	config=''; \
	if [ -f .gitleaks.toml ]; then config='--config .gitleaks.toml'; fi; \
	gitleaks detect --source . --no-git --redact --exit-code 1 $$config
.PHONY: lint-secrets

lint-tracked-env: ## Reject tracked environment files.
	@set -eu; \
	tracked="$$(git ls-files)"; \
	if printf '%s\n' "$$tracked" | grep -E '(^|/)\.env($$|\.)' | grep -vE '(^|/)\.env\.dist$$'; then \
		echo '::error::an environment file is tracked'; \
		exit 1; \
	fi
.PHONY: lint-tracked-env

lint-secrets-history: ## Scan the full git history for committed secrets.
	@set -eu; \
	config=''; \
	if [ -f .gitleaks-history.toml ]; then config='--config .gitleaks-history.toml'; \
	elif [ -f .gitleaks.toml ]; then config='--config .gitleaks.toml'; fi; \
	gitleaks git --redact --exit-code 1 $$config
.PHONY: lint-secrets-history

lint-dependencies: ## Scan lockfiles and manifests for known vulnerabilities.
	@set -eu; \
	config=''; \
	if [ -f .docker/.trivy.yaml ]; then config='--config .docker/.trivy.yaml'; fi; \
	report="$${SECURITY_REPORT:-false}"; \
	if [ "$$report" = 'true' ]; then fail_args='--exit-code 0'; \
	else fail_args='--ignore-unfixed --exit-code 1'; fi; \
	trivy fs --scanners vuln --severity HIGH,CRITICAL \
		--skip-dirs .git --skip-dirs node_modules --skip-dirs .npm-cache --skip-dirs .docker/tools \
		--no-progress $$config $$fail_args .
.PHONY: lint-dependencies

lint-licenses: ## Check the project license and manifest declaration.
	@set -eu; \
	status=0; \
	if [ ! -f LICENSE ] && [ ! -f LICENSE.md ]; then echo '::error file=LICENSE::missing LICENSE'; status=1; fi; \
	if [ -f package.json ]; then \
		jq -e '(.license // "") != ""' package.json >/dev/null \
			|| { echo '::error file=package.json::missing license'; status=1; }; \
	fi; \
	exit $$status
.PHONY: lint-licenses

lint-js: deps ## Type-check TypeScript and build Astro.
	@npm run lint
.PHONY: lint-js

lint-skills: ## Validate shipped skill frontmatter.
	@node scripts/validate-skills.mjs skills
.PHONY: lint-skills

spellcheck: ## Check spelling.
	@cspell --config $(CSPELL_CONFIG) --no-progress --no-summary $(SPELL_PATHS)
.PHONY: spellcheck
