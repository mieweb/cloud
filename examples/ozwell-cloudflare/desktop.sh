#!/bin/sh
set -eu
: "${OZWELL_COMPUTER_TOKEN:?Set the desktop access token before starting Ozwell}"

startxfce4 &
google-chrome-stable --ozone-platform=x11 --disable-dev-shm-usage \
    --no-first-run --no-default-browser-check --new-window about:blank &
exec /usr/bin/node /opt/ozwell-computer/dist/cli.js
