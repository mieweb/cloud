# Try Ozwell Computer on Cloudflare

This starts one XFCE desktop with a visible Google Chrome window. You can use Chrome through the browser viewer and inspect the same window through Ozwell’s API or MCP. The [standalone example](examples/ozwell-cloudflare/) uses the published Ozwell image and Wrangler directly. You can copy that directory anywhere and start at step 2.

Verified with local Wrangler on an Apple Silicon Mac. The viewer opened **Example Domain** in Chrome, Ozwell reported the matching X11 window title, and the MCP screenshot tool returned a PNG. The Cloudflare deployment command passed a dry run. A live account deployment is the remaining test.

## 1. Open the example

From the root of this repository, run:

```sh
cd examples/ozwell-cloudflare
```

You’ll need a Cloudflare account on the **Workers Paid** plan with Containers enabled, a working Docker engine, Node.js 22.12 or newer, and OpenSSL. On a Mac, Docker Desktop or OrbStack can build the Linux amd64 image. Allow several minutes for the first build and upload. [Cloudflare Containers quickstart](https://developers.cloudflare.com/containers/get-started/)

## 2. Set up Wrangler and a desktop token

Use the same terminal for the remaining commands. This shell function pins the Wrangler version. The token grants control of the desktop. The command generates it once and saves it in a private, Git-ignored file excluded from the Docker image.

```sh
wrangler_trial() { npx --yes wrangler@4.169.1 "$@"; }
docker info >/dev/null
wrangler_trial --version
test -f .dev.vars || (umask 077 && printf 'OZWELL_COMPUTER_TOKEN=%s\n' "$(openssl rand -hex 32)" > .dev.vars)
```

## 3. Deploy

If you want to preview the exact setup locally first, run `wrangler_trial dev --local`, open the localhost URL it prints, and sign in as described in step 4. Press Ctrl-C when finished. To run on Cloudflare, continue below.

```sh
wrangler_trial login
wrangler_trial whoami
```

Confirm the account shown by `whoami`. The [Wrangler config](examples/ozwell-cloudflare/wrangler.jsonc) names the Worker **ozwell-x11-trial**. If that name already belongs to another Worker in your account, change the `name` field before deploying.

```sh
wrangler_trial deploy --secrets-file .dev.vars
```

Wrangler builds the desktop image, uploads it, and prints the Worker’s HTTPS URL. Copy that exact URL. [Deploying Containers](https://developers.cloudflare.com/containers/guides/deploy/) · [Deploying Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/#upload-secrets-alongside-code)

## 4. Open Chrome and verify the agent sees it

1. Open the Worker URL in your browser. On macOS, copy the token with the command below, paste it into **Desktop token**, and click **Open desktop**. On other platforms, copy the value after `=` from `.dev.vars`.

   ```sh
   cut -d= -f2- .dev.vars | tr -d '\n' | pbcopy
   ```

2. The first authenticated request starts the computer. Once the XFCE viewer opens, click the Chrome window and visit **https://example.com**. You should see **Example Domain**.
3. Set `TRIAL_URL` to the URL Wrangler printed, without a trailing slash, and list the windows. Look for `Google-chrome` and the page title. This checks the actual X11 window, including input from the viewer.

   ```sh
   TRIAL_URL='https://ozwell-x11-trial.YOUR-SUBDOMAIN.workers.dev'
   . ./.dev.vars
   curl --fail-with-body -sS -H "Authorization: Bearer $OZWELL_COMPUTER_TOKEN" \
     "$TRIAL_URL/api/v1/windows"
   ```

4. To see the agent’s view, save a screenshot. For an MCP client that supports Streamable HTTP, use `$TRIAL_URL/mcp` with the same Bearer token and call the `screenshot` tool. [Ozwell API and MCP](https://github.com/mieweb/ozwell-computer/tree/v2026.11.4#architecture)

   ```sh
   curl --fail -sS -H "Authorization: Bearer $OZWELL_COMPUTER_TOKEN" \
     "$TRIAL_URL/api/v1/screenshot?max_dimension=1280" -o /tmp/ozwell-desktop.png
   ```

The trial uses one `standard-3` instance (2 vCPUs, 8 GiB RAM). Closing the viewer and stopping API traffic lets the ten-minute inactivity timeout take effect. This trial starts from the image after a cold start, so Chrome and Firefox return, while apps installed interactively and browser-profile changes are temporary. [Instance sizes](https://developers.cloudflare.com/containers/platform/limits/) · [Sandbox lifetime](https://developers.cloudflare.com/sandbox/concepts/lifetime/)

## 5. Inspect or remove the trial

If the first request returns 503, wait a few seconds and retry. If the desktop opens without Chrome, open an XFCE terminal in the viewer and run `google-chrome-stable --ozone-platform=x11 --disable-dev-shm-usage` to see its startup error. In a second terminal, run the following from the example directory to check logs and instance state. Use the application ID associated with **this trial** in the list.

```sh
npx --yes wrangler@4.169.1 containers list
TRIAL_APP_ID='paste-the-trial-application-uuid-here'
npx --yes wrangler@4.169.1 containers instances "$TRIAL_APP_ID"
npx --yes wrangler@4.169.1 tail
```

When finished, close the viewer and press Ctrl-C in the log terminal. In that same terminal, delete the trial Container application and the Worker named in this directory’s config. These commands discard the trial desktop. [Wrangler Container commands](https://developers.cloudflare.com/workers/wrangler/commands/containers/)

```sh
npx --yes wrangler@4.169.1 containers delete "$TRIAL_APP_ID"
npx --yes wrangler@4.169.1 delete
```

If you also want to remove the uploaded image, find its exact tag with `npx --yes wrangler@4.169.1 containers images list` and pass just that trial tag to `npx --yes wrangler@4.169.1 containers images delete`.
