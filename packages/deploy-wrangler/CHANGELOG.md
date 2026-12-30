# @mieweb/deploy-wrangler

## 0.9.0

### Patch Changes

- @mieweb/deploy-contract@0.9.0

## 0.8.0

### Patch Changes

- 77d9885: Run `mieweb exec <instance> -- <program> [arg ...]` by instance name or ID on Manager and Cloudflare. Manager also accepts HTTP proxy names and an optional site to disambiguate guests.
  - @mieweb/deploy-contract@0.8.0

## 0.7.0

### Patch Changes

- @mieweb/deploy-contract@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies [6648d9e]
  - @mieweb/deploy-contract@0.6.0

## 0.5.1

### Patch Changes

- @mieweb/deploy-contract@0.5.1

## 0.5.0

### Patch Changes

- @mieweb/deploy-contract@0.5.0

## 0.4.0

### Patch Changes

- Add the `mieweb` package so `npx mieweb login` works, or install it globally to
  run `mieweb` directly. Keep Wrangler optional: Cloudflare commands use an
  existing installation or fetch Wrangler on demand with npx. Other targets do
  not install or invoke it. Existing project Wrangler versions and
  `MIEWEB_REAL_WRANGLER` overrides retain precedence.
  - @mieweb/deploy-contract@0.4.0

## 0.3.1

### Patch Changes

- 4eeadf2: Republish: `@mieweb/deploy-wrangler@0.3.0` was published with an unresolved `workspace:*` dependency on `@mieweb/deploy-contract` and can't be installed (nor can `@mieweb/cli@0.3.0`, which depends on it). Publishing with npm instead of pnpm is now refused, and CI checks packed tarballs for `workspace:` ranges.
  - @mieweb/deploy-contract@0.3.1

## 0.3.0

### Minor Changes

- b3a9226: Introduce the deploy-provider contract and a Cloudflare reference provider.

  - `@mieweb/deploy-contract` (new): a minimal, provider-agnostic `DeployProvider`
    TypeScript interface plus a conformance test-kit. The CLI consumes it; deploy
    backends implement it. No wrangler.jsonc field names, backend API shapes, or
    resource-URI grammar leak into the contract — those stay provider details.
    Includes an auth surface: optional `login`/`logout`/`whoami` verbs, an
    `AuthStatus` type, and an `AuthError` (the control-plane analogue of
    `UnsupportedBindingError`) providers throw on backend 401/403 so the CLI can
    prompt the user to log in. Credentials never travel through the contract — a
    provider reads them from the environment via `createProvider(env)`, and
    `targetConfig` is documented as non-secret. Runtime values (`AuthError`,
    `RESOURCE_KINDS`) ship as plain ESM so bare-`node` providers can import them
    without a TypeScript loader; declarations use `.d.mts` and the factory env
    type is a dependency-free record (no `@types/node` required).
  - `@mieweb/deploy-wrangler` (new): the Cloudflare **reference** provider. Wraps
    the pinned `wrangler` binary (`deploy`/`dev`/`tail`, plus
    `login`/`logout`/`whoami` mapped to their wrangler equivalents) and reads
    resource handles back from the manifest — reloading `wrangler.jsonc` after a
    deploy so auto-provisioned, written-back ids are surfaced. Deploy failures that
    are actually auth failures map to `AuthError`; a signal-killed child is treated
    as failure; `dev` exposes a `closed` promise so a crashed dev returns instead
    of hanging. It runs the project's own `wrangler` (or `MIEWEB_REAL_WRANGLER`). It is the canonical implementation other
    providers (opensource-server, future AWS/GCP) are measured against via the
    test-kit.
  - `@mieweb/cli`: `deploy`/`dev`/`tail`/`login`/`logout`/`whoami`/`destroy` now
    route through a resolved `DeployProvider`. Cloudflare resolves to the wrangler
    reference provider; other targets can name a provider package in
    `mieweb.jsonc` (`targets[t].provider`). Targets without a provider fall
    through to the existing behavior unchanged. The data-plane `bindings` bag is
    stripped from the provider's `targetConfig`, and `AuthError` is surfaced
    with an actionable "run `mieweb login`" hint.

### Patch Changes

- Updated dependencies [b3a9226]
  - @mieweb/deploy-contract@0.3.0
