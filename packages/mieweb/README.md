# `mieweb`

The command-line entry point for [mieweb/cloud](https://github.com/mieweb/cloud).
Requires Node.js 22.18 or newer.

Sign in to os.mieweb.org through your browser, check the active target, Manager
URL and account with `whoami`, and deploy from your project directory.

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

The default target is `mieweb` (os.mieweb.org). For CI, set `MIEWEB_OS_TOKEN`
to a Manager API key. To select another target, use `--target`, `MIEWEB_TARGET`,
or `target` in `mieweb.jsonc`, in that order.

Cloudflare users can run `mieweb --target cloudflare login` and
`mieweb --target cloudflare deploy`. Only the Cloudflare target uses Wrangler,
which the CLI can fetch on demand.

This package runs the existing `@mieweb/cli` implementation. See the
[CLI documentation](https://github.com/mieweb/cloud/tree/main/packages/cli) for
commands, target behavior, and optional adapter dependencies.
