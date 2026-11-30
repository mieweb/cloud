# mieweb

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
