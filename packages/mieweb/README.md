# `mieweb`

The command-line entry point for [mieweb/cloud](https://github.com/mieweb/cloud).
Requires Node.js 22.16 or newer.

```sh
npx mieweb login
npx mieweb whoami
npx mieweb deploy
```

Or install once:

```sh
npm install -g mieweb
mieweb login
mieweb whoami
mieweb deploy
```

Wrangler is optional. Cloudflare commands use a project-installed Wrangler when
present, or fetch it on demand. `MIEWEB_REAL_WRANGLER` takes precedence as an
explicit executable override. Installing `mieweb` does not install Wrangler,
and other targets do not fetch or run it. Login uses the active target's
provider; Cloudflare is the default. Select a target with `--target`,
`MIEWEB_TARGET`, or `mieweb.jsonc`.

This package runs the existing `@mieweb/cli` implementation. See the
[CLI documentation](https://github.com/mieweb/cloud/tree/main/packages/cli) for
commands, target behavior, and optional adapter dependencies.
