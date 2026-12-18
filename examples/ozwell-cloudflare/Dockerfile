FROM ghcr.io/mieweb/ozwell-computer:v2026.11.4

USER root
ADD https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb /tmp/chrome.deb
RUN apt-get update \
    && apt-get install -y --no-install-recommends /tmp/chrome.deb tini xauth xvfb dbus-daemon \
    && rm -rf /var/lib/apt/lists/* /tmp/chrome.deb \
    && install -d -m 0700 -o desktop -g desktop /home/desktop/run \
    && install -d -m 1777 /tmp/.X11-unix /tmp/.ICE-unix

COPY --chmod=755 desktop.sh /usr/local/bin/ozwell-trial-desktop
ENV HOME=/home/desktop DISPLAY=:0 XDG_RUNTIME_DIR=/home/desktop/run \
    XDG_SESSION_TYPE=x11 LIBGL_ALWAYS_SOFTWARE=1 \
    OZWELL_COMPUTER_HOST=0.0.0.0 OZWELL_COMPUTER_UPDATE_URL=off
USER desktop
WORKDIR /home/desktop
EXPOSE 8080
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/bin/xvfb-run", "--server-num=0", "--server-args=-screen 0 1280x800x24 -nolisten tcp +extension RANDR +extension DAMAGE", "/usr/bin/dbus-run-session", "--", "/usr/local/bin/ozwell-trial-desktop"]
