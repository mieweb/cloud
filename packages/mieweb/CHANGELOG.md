# mieweb

## 0.9.0

### Patch Changes

- @mieweb/cli@0.9.0

## 0.8.0

### Patch Changes

- Updated dependencies [77d9885]
  - @mieweb/cli@0.8.0

## 0.7.0

### Patch Changes

- Updated dependencies [2439420]
  - @mieweb/cli@0.7.0

## 0.6.0

### Minor Changes

- 6648d9e: Add `mieweb exec --site <id> --container <id> -- <program> [arg ...]` for running a one-shot command in an existing guest through a provider with the optional `exec` capability. Preserve argument boundaries, output bytes, and the guest process exit status.

### Patch Changes

- Updated dependencies [6648d9e]
  - @mieweb/cli@0.6.0

## 0.5.1

### Patch Changes

- Updated dependencies [5a66473]
  - @mieweb/cli@0.5.1

## 0.5.0

### Patch Changes

- Updated dependencies [0f7306d]
  - @mieweb/cli@0.5.0

## 0.4.0

### Minor Changes

- Add the `mieweb` package so `npx mieweb login` works, or install it globally to
  run `mieweb` directly. Keep Wrangler optional: Cloudflare commands use an
  existing installation or fetch Wrangler on demand with npx. Other targets do
  not install or invoke it. Existing project Wrangler versions and
  `MIEWEB_REAL_WRANGLER` overrides retain precedence.

### Patch Changes

- Updated dependencies
  - @mieweb/cli@0.4.0
