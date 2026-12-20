# Contributing

[中文版](./CONTRIBUTING_CN.md)

Thanks for your interest in OpenBitFun! OpenBitFun is a multi-platform AI programming environment powered by Rust and TypeScript, with shared core logic across Desktop/CLI/Server. This guide explains how to contribute effectively.

## Code of Conduct

Be respectful, kind, and constructive. We welcome contributors of all backgrounds and experience levels.

## Quick Start

### Prerequisites

- Node.js 22.12+ (LTS recommended)
- pnpm 12.26.0 (install with `npm install -g pnpm@12.26.0`)
- Rust toolchain (install via [rustup](https://rustup.rs/)). The native desktop app requires Rust 1.97 or newer.
- Linux desktop builds also require GTK4, libadwaita, and WebKitGTK 6.0 development packages
- macOS DMG packaging requires Python 3.11 or newer with pip. The packager searches `python3`, versioned interpreters, Homebrew, python.org, pyenv, and uv; set `OPENBITFUN_DMG_PYTHON` only to force a specific executable.
- The pinned [NSH CLI](docs/architecture/nsh-frontend.md) (`v0.10.1`) is installed automatically during `pnpm install` into `~/.nsh/bin` and linked into `node_modules/.bin/nsh` (run `pnpm run nsh:install` manually if needed, or set `OPENBITFUN_SKIP_NSH_INSTALL=1` to opt out)

OpenBitFun standardizes local JavaScript builds and CI on Node.js 22.12+. The GitHub
Actions upgrades in this repository use Node.js 24-compatible action runtimes,
but project scripts should run on Node.js 22.12+ unless a narrower local guide
says otherwise. After switching from an older Node.js version, rerun
`pnpm install`.

#### Build Prerequisites Check

When `cargo check --workspace`, `cargo check -p openbitfun-desktop`, or pnpm build
commands fail with confusing resource errors, run the preflight check to identify
missing prerequisites and get actionable fix commands:

```bash
pnpm run check:build-prereqs           # check only
pnpm run check:build-prereqs -- --fix  # attempt to fix missing prerequisites
```

The check detects:

- Missing `node_modules` or broken pnpm virtual store entries (fix: `pnpm install`)
- Missing `src/apps/extension-host/dist` Bun Host entry (fix: `pnpm run plugin-host:prepare`)
- Missing or mismatched pinned NSH CLI (`v0.10.1`, fix: `pnpm run nsh:install`)

### Install dependencies

```bash
pnpm install
```

`pnpm install` also verifies/installs the pinned NSH CLI (`v0.10.1`, SHA-256 verified) into `~/.nsh/bin` and links it into `node_modules/.bin/nsh` so all `pnpm run ...` scripts and `pnpm exec nsh ...` work without modifying `PATH` (set `OPENBITFUN_SKIP_NSH_INSTALL=1` to skip). To invoke bare `nsh` directly in your shell, add `~/.nsh/bin` to `PATH`.

The pnpm workspace uses the root `pnpm-lock.yaml` as its dependency lockfile;
do not commit `package-lock.json` files for workspace packages. The standalone
`packages/dsh-acp` npm package and `src/apps/extension-host` Bun host retain their
own lockfiles and preparation commands. Keep generated `gen/` directories (Data Tools, installer, MiniApp shell)
and local implementation-process notes out of Git.

#### Desktop downloads behind a proxy

At the repository root, `pnpm dev` runs `desktop:dev` and `pnpm build` runs `desktop:build`.
On the first Web build, both commands reuse the installed
NSH Web runtime or cache the verified archive under `target/nsh-runtime/<version>/`.
Run `pnpm run desktop-nsh:web` to check this step without compiling Rust.

- The NSH installer, Web runtime and remote desktop downloads use system curl first. Set `HTTPS_PROXY` if needed. If the proxy signs HTTPS traffic with a private CA, trust that CA in the OS or point `CURL_CA_BUNDLE` at its PEM bundle.
- If GitHub is blocked, copy the original archive named in the error (for example, `nsh-web.tar.gz`) to a directory, set `OPENBITFUN_DOWNLOAD_DIR` to that directory and rerun the command. Local files must match the pinned SHA-256. Missing files are fetched normally.
- For native-only work, use `pnpm run desktop:dev --no-web` or `pnpm run desktop:build --no-web`. The latter omits browser access even when an older Web bundle is cached.

### Common commands

```bash
# Desktop: the native NSH app (src/apps/desktop-nsh + src/nsh-ui + the backend library)
pnpm run desktop:dev                # build the UI bundle, backend and runner (cargo profile `desktop-dev`), then run it
pnpm run desktop:dev -- --isolated-data # opt into checkout-local test data
pnpm run desktop:preview:debug      # run the last development build without rebuilding
pnpm run prepare:dsh-profile        # optional: compile the DeepSeek Harness bridge for local sessions

# Desktop (packaged app for this OS: target/desktop-nsh/)
pnpm run desktop:build              # release profile; desktop:build:release-fast for a faster local package

# UI suite and native smoke test
pnpm run e2e:ui                     # headless NSH UI suites (cd src/nsh-ui && nsh test .)
pnpm run e2e:smoke                  # launches the built app on a scratch profile and drives it over OBP
```

> `pnpm install` provisions the pinned NSH CLI (`v0.10.1`) for local builds. `desktop:dev` rebuilds before every launch. For UI-only hot reload, use `pnpm run nsh-ui:dev`. See [`docs/architecture/nsh-frontend.md`](docs/architecture/nsh-frontend.md).

Both launchers use the installed app's data by default, including existing model
settings, workspaces, and sessions. Use `--isolated-data` for persistent test data
under the current checkout's `.openbitfun/desktop-dev/` directory. Explicit
storage environment overrides still take precedence; `--shared-data` remains a
compatible way to request the default mode.

> For the full script list, see [`package.json`](package.json). For agent-specific commands, verification, and architecture rules, see [`AGENTS.md`](AGENTS.md).

### Desktop debugging tools

The desktop app is a native NSH app with no WebView DevTools. Debug the UI with
`pnpm run nsh-ui:dev` (browser devtools on the web target) and the
headless suites (`cd src/nsh-ui && nsh test .`); backend logs are in the session
log directory (Settings → Logs).

## Code Standards and Architecture Constraints

Use [`AGENTS.md`](AGENTS.md) as the canonical source for repository-wide rules,
layer boundaries, and how to choose verification. In contributor-facing terms:

- Logs are English-only and should stay useful, not noisy.
- User-visible copy should use the project i18n flow; do not share the desktop
  UI locale catalogs with smaller surfaces.
- Shared core must stay platform-agnostic. Desktop host details belong in app
  adapters and flow through typed capability interfaces; use the production
  transport adapter when event delivery is needed.
- Backend commands use `snake_case` command names and structured `request`
  payloads (`// @backend-command` handlers registered in `backend_commands!`).
- Product architecture, feature-boundary, dependency-boundary, and build-speed
  work must follow `docs/architecture/product-architecture.md` and
  `docs/architecture/rust-build-dependency-boundaries.md`.
- Feature-specific rules belong in the nearest module `AGENTS.md`.

## Key Contribution Focus Areas

1. Contribute good ideas/creativity (features, interactions, visuals, etc.) by opening issues
   > Product managers and UI designers are welcome to submit ideas quickly via PI. We will help refine them for development.
2. Improve the Agent system and overall quality
3. Improve system stability and strengthen foundational capabilities
4. Expand the ecosystem (Skills, MCP, or better support for domain-specific development scenarios)

## Contribution Workflow and PR Expectations

### What to Contribute (Beyond Features and Fixes)

We welcome contributions beyond standard feature or bug-fix PRs. Examples include:

| Contribution area | Location / files | Example |
| --- | --- | --- |
| Prompts | `src/crates/assembly/agent-content/prompts/agents/` | Add or refine built-in prompts; keep selection and runtime policy in their existing owners |
| Tools | `src/crates/assembly/core/src/agentic/tools/implementations/`, `src/crates/assembly/core/src/agentic/tools/registry.rs` | Add tool implementations and register them in the tool registry |
| Subagents | `src/crates/assembly/core/src/agentic/agents/definitions/`, `src/crates/assembly/core/src/agentic/agents/registry/` | Add subagent definitions and register them with the owning registry |
| Mode contributions | `src/crates/assembly/core/src/agentic/agents/definitions/`, `src/crates/assembly/agent-content/prompts/agents/`, `src/nsh-ui/src/locales/` | Keep mode policy, built-in prompts, and owning UI copy in sync |
| Playbook and scenario guides | `src/shared/interactive-capabilities/catalog.json`, owning app README | Maintain the source catalog and run `pnpm run capabilities:generate`; `website/` consumes the generated catalog |

### Before you start

- Open an issue to describe the problem or proposal, especially for larger changes, to avoid duplication and design conflicts
- For new features or UI changes, discuss the design direction early to ensure it fits the product experience
- Use the issue and PR templates as a guide. Keep the PR focused and explain any skipped verification when it matters.

### PR title and description

We recommend using Conventional Commits for clearer history and better automation:

- `feat:` new feature
- `fix:` bug fix
- `docs:` documentation
- `chore:` maintenance/deps
- `refactor:` refactor without behavior change
- `test:` tests

UI changes should include before/after screenshots or a short recording for fast review.

If your work is AI-assisted, please note it in the PR and indicate testing level (untested/lightly tested/fully tested) to help reviewers assess risk.

Do not commit transient AI prompts, local absolute paths, generated scratch files, pairing secrets, tokens, certificates, or unrelated artifacts. Keep the PR focused on the intended product or maintenance change.

Git objects larger than 5 MiB are rejected by the Repository Object Sizes check,
including files added in an intermediate commit and deleted before the PR's final
commit. Keep build artifacts outside Git. Existing bundled Chinese fonts have
exact-object exceptions in `scripts/git-object-size-policy.json`; changes to those
exceptions require review. Check a proposed history with
`node scripts/check-git-object-sizes.mjs --base origin/main --head HEAD`, or omit
`--base` to check all reachable history. Verify the checker with
`node --test scripts/check-git-object-sizes.test.mjs`.

### Branch management

**The `main` branch is the default collaboration branch and accepts feature PRs.** Since this repo encourages product managers and developers to use AI-generated code for rapid validation or idea submission, **please open all PRs targeting the `main` branch**.

### Scope

Keep PRs small and focused. Avoid bundling unrelated changes.

## Testing and Verification

Run the smallest checks that match the changed files and behavior. CI covers
full builds and broad test suites; local prechecks should stay focused unless
the change affects build, packaging, release behavior, or a path CI cannot
protect.

Common local checks:

| Change type | Typical verification |
| --- | --- |
| Repository metadata or GitHub config | `pnpm run check:repo-hygiene && pnpm run check:github-config && git diff --check` |
| Frontend runtime or UI | `pnpm exec nsh check src/nsh-ui`, plus the nearest focused `nsh test` suite when behavior changed |
| Rust shared runtime or services | Follow the nearest module `AGENTS.md`: one package/test target and the minimum required features |
| Desktop backend / native host integration | `cargo check -p openbitfun-desktop` |
| i18n resources | `pnpm run i18n:audit` |
| i18n contract or shared terms | `pnpm run i18n:generate && pnpm run i18n:contract:test && pnpm run i18n:audit` |

For UI changes, include screenshots or a short recording when helpful. If you
cannot run a relevant check, explain why in the PR and provide a lower-risk
manual verification path.

For desktop UI changes run `cd src/nsh-ui && nsh check && nsh test .`
(`pnpm run e2e:ui`), plus `pnpm run theme:color-audit:all` for theme or color changes.

## Security and Compliance

- Do not commit secrets, tokens, certificates, or any sensitive data
- When adding dependencies, ensure license compatibility and explain the purpose

## Thanks

Every contribution matters. Issues, PRs, and suggestions are all welcome!
