# `@mieweb/cli` — the `mieweb` command

Run `npx mieweb`, or install `npm install -g mieweb` and use `mieweb` directly.
The unscoped [`mieweb`](../mieweb) package is the public entry point;
`@mieweb/cli` remains available for existing consumers. See the
[CLI quickstart](../../README.md#using-the-mieweb-cli) for login and command examples.

The default target is `mieweb`, which connects to the os.mieweb.org Manager
through the bundled `@mieweb/os-cloud-provider`. Run `mieweb login` for browser
sign-in or set `MIEWEB_OS_TOKEN` in CI. Use `mieweb whoami` to check the
account and `mieweb deploy` from a project to create or update its container.
Set `targets.mieweb.instanceUrl` to use a different Manager.

```sh
mieweb [--target <mieweb|cloudflare|local>] <command> [...args]
```

`--target` takes precedence over `MIEWEB_TARGET`, then `target` in
`mieweb.jsonc`. For local development, `mieweb --target local dev` starts the
Node host harness with local adapters. On the `mieweb` target, `dev` runs the
same harness with that target's bindings.

Select `--target cloudflare` to use Wrangler. The CLI uses
`MIEWEB_REAL_WRANGLER`, a project-installed Wrangler, or an on-demand download,
in that order. Any target can override its deploy provider with
`targets.<target>.provider` in `mieweb.jsonc`.

## Access to protected HTTP services

`mieweb login` signs you in to the deployment provider. A deployed app can
require a separate sign-in through a reverse proxy such as nginx with
oauth2-proxy or Cloudflare Access.

For example, `mieweb exec billing-api.example.org -- id` on the `mieweb`
target asks Manager to find a container and run `id`. It never requests
`https://billing-api.example.org/`. To check browser access, open that URL
and sign in there. Keep `MIEWEB_OS_TOKEN` and Wrangler credentials out of
requests to the app.

### Proposed behavior for commands that call a service URL

The CLI does not yet handle proxy sign-in. The proposal in
[mieweb/opensource-server#563](https://github.com/mieweb/opensource-server/issues/563)
follows the approach used by [Cloudflare Access Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/).

- On a `401`, look for `resource_metadata` in the
  [`WWW-Authenticate` challenge](https://www.rfc-editor.org/rfc/rfc9728.html#section-5).
  Validate the resource and issuer before starting sign-in. Distinguish a
  proxy challenge from the app's own response. Avoid suggesting
  `mieweb login` when the deployment credentials are still valid.
- Open the system browser for the authorization code flow with PKCE. Over SSH,
  offer a device code when the server supports it. In unattended runs, report
  which service needs credentials without opening a browser or waiting for input.
- Store the proxy grant securely for the intended service, refresh it silently
  when possible, and ask again when needed. Leave cookies in the browser and
  preserve the app's own `Authorization` header.
- Retry only requests that are safe to repeat. For an interrupted upload,
  check the server's offset before resuming.

## List running containers

On the default `mieweb` target, run this command from any directory to see
the running containers your account can access on the selected Manager.

```sh
mieweb containers list
mieweb containers list --json
```

The table shows the site ID, container ID, hostname, node and status.
The command uses the same Manager and credentials as `mieweb whoami`.
`MIEWEB_OS_SITE_ID` selects a single site and takes precedence over
`targets.mieweb.siteId` in the project configuration. With neither set,
the command lists running containers across all sites visible to your account.

On the Cloudflare target, `mieweb --target cloudflare containers list`
forwards to Wrangler and lists Cloudflare container applications.

## Run a command in a container

### Manager

Sign in with `mieweb login` or set `MIEWEB_OS_TOKEN` in CI.
Select a guest you can manage by its hostname, HTTP proxy name, fully
qualified proxy hostname, or Manager container ID. The CLI resolves it to a
site and container, then submits the command once. A guest can have several
proxy names or none. If a name matches several guests, pass a site or use
the explicit Manager IDs from `mieweb containers list`.

Managers with [authenticated guest exec](https://github.com/mieweb/opensource-server/pull/548)
run the command as the guest account matching your Manager login. The request
fails if Manager cannot switch to that account.

```sh
mieweb exec billing-api -- node --version
mieweb exec billing-api.example.org -- id
mieweb exec --site 2 billing-api -- id
mieweb exec --site 2 --container 41 -- node --version
```

The first argument after `--` is the program. Each remaining argument goes to it
literally, including empty strings and flags such as `--target`. Shell expansion
by your local shell still applies. The command runs once, with no terminal or
stdin. The CLI sends guest output to the matching local streams and exits with
the guest status. If the Manager caps a stream, the CLI reports which one on
stderr.

CLI, Manager, and transport failures exit with status 125 and a
`[mieweb exec] Request failed:` diagnostic. A guest that exits 125 gets a final
`[mieweb exec] Guest exited with status 125.` line on stderr. If the connection
breaks after submission, the command may already have run. Check its effect
before issuing another request.

Exec requires an updated Manager and an exec-capable
`@mieweb/os-cloud-provider`. The CLI prefers the provider installed in the
current project. For a pull request preview, install the provider tarball from
the OS provider preview workflow's job summary in that project. For a local
build, point `targets.mieweb.provider` at the provider's
built entry point and configure `targets.mieweb.instanceUrl` for the test
Manager. Named instance lookup uses the built-in providers.

### Cloudflare

Select a running instance by its name or Cloudflare instance ID.

```sh
mieweb --target cloudflare exec billing-api -- node --version
```

Use Wrangler 4.172.0 or newer and a Cloudflare login with write access to the
container. The CLI searches for the exact instance name across applications
in the selected account. If several instances match, it lists their IDs so
you can choose one. Passing an instance ID skips discovery. Wrangler runs
the command with `containers ssh` and returns its exit status. Arguments such as
`1e2` or `0xff` require a POSIX `sh` in the image so the CLI can preserve their
literal spelling through Wrangler's argument parser.

Wrangler authenticates to Cloudflare and opens the instance's SSH session.
To see which guest user and groups that session uses, run
`mieweb --target cloudflare exec billing-api -- id`.

## Images (Cloudflare Containers)

Build container images once, distribute them with **skopeo**
(see [container-plan.md](../../container-plan.md)).

**Prerequisites:** `skopeo` plus a builder — `buildah` (preferred) or `docker`.

```sh
brew install skopeo buildah        # macOS
# apt/dnf install skopeo buildah   # Linux
```

The CLI reads the `containers` array in `wrangler.jsonc` (class → Dockerfile)
and the per-target `registry` block in `mieweb.jsonc`:

```jsonc
// mieweb.jsonc
{
  "targets": {
    "mieweb": {
      "registry": {
        "url": "cr.os.mieweb.org",
        "project": "cloud-apps",
        "username": "robot$cloud-apps+ci",
        "authFile": "~/.config/mieweb/registry-auth.json"
      }
    }
  }
}
```

### Commands

```sh
mieweb images build                  # build every containers[] image (buildah/docker)
mieweb images push                   # build + skopeo copy to the configured registry, pin digests
mieweb --target cloudflare images push  # delegate to `wrangler containers push`
mieweb images inspect CONVERTER      # skopeo inspect by binding name or class name
mieweb images status                 # lockfile pins vs. what's live in the registry

mieweb registry login --target mieweb    # skopeo login (writes authFile; password prompted, never argv)
mieweb registry logout --target mieweb
```

### Conventions

- **Naming:** `docker://<registry.url>/<project>/<class_name lowercased>:<git short SHA>`,
  plus a `latest` moving tag. `project` defaults to the wrangler app `name`.
- **Lockfile:** pushes pin the manifest digest per class per target in
  `.mieweb/images.lock.json` (commit it — it's what makes deploys reproducible).
  `mieweb images status` reports drift between the pin and the registry's `latest`.
- **Auth:** prefer `authFile` (written by `mieweb registry login`) over inline
  credentials; secrets are never passed on the command line or logged.
  Harbor robot accounts (`robot$project+name`) are the expected CI identity.
- **Cloudflare:** the managed registry is wrangler's job — `images push` on the
  `cloudflare` target hands off to `wrangler containers push` rather than
  reimplementing its auth with skopeo.
