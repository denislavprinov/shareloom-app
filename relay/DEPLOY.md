# Deploying the relay

One small VPS runs two containers (`compose.yaml`):

- `caddy` owns TCP 80 and 443 and the Let's Encrypt certificate for the relay domain. It sends
  `/speed/*` to the speed server and everything else to the iroh relay (`Caddyfile`).
- `relay` runs the one `shareloom-relay` binary: the speed server on `:8080`, the iroh relay (plain HTTP,
  Caddy terminates TLS) on `:3340`, and QUIC address discovery (QAD) on UDP `7842` with Caddy's
  certificate, read from Caddy's data volume (mounted read-only).

The app's relay is `SHARELOOM_RELAY_URL`, else `https://relay.loomshare.app`.

## Settings

| Variable | Default | |
|---|---|---|
| `SPEED_BIND` | `0.0.0.0:8080` | the speed server |
| `IROH_RELAY_BIND` | `127.0.0.1:3340` | the iroh relay's HTTP listener |
| `IROH_QUIC_BIND` | `[::]:7842` | QAD (UDP) |
| `IROH_QUIC_CERT`, `IROH_QUIC_KEY` | unset | QAD runs only when both are set |
| `IROH_CLIENT_RX_BPS` | `2097152` | per-client receive limit in bytes per second; `0` means no limit. Over a relay path it also bounds split looms' first loads and long prompts |

`compose.yaml` sets the first two and both certificate paths, and passes `IROH_CLIENT_RX_BPS` from the
shell or the `.env` next to it (else `2097152`). On the first boot Caddy has no certificate
yet: the relay checks every 30 s and logs `QAD waiting for <cert> and <key>: <reason>` until it can open both files.

## 1. Check the files locally

```sh
RELAY_DOMAIN=relay.example.test ACME_EMAIL=a@b.c docker compose -f relay/compose.yaml config -q
docker run --rm -e RELAY_DOMAIN=relay.example.test -e ACME_EMAIL=a@b.c \
  -v "$PWD/relay/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.11.7 caddy validate --config /etc/caddy/Caddyfile
docker build -t shareloom-relay relay
```

Expected: no output from `config -q`; `Valid configuration`; the image builds.

## 2. The VPS and the domain

Request to the owner:

> Please create a small VPS (for example Hetzner CX23, Ubuntu 24.04, €5.99/month before VAT on 2026-11-01)
> and give me SSH access. Point DNS `A` records (and `AAAA` if it has IPv6) for the relay domain
> (`relay.loomshare.app`) to it. Open TCP 80, TCP 443 and UDP 7842 in the provider firewall.
> Tell me the domain and a contact email for Let's Encrypt.

Expected: SSH works, and `dig +short <domain>` returns the VPS IP. Read the IPv6 note below before adding
the `AAAA` record.

## 3. Deploy

The VPS needs Docker Engine with the compose plugin. Copy `relay/` to it without the build output, then
run compose from inside that dir (`compose.yaml` builds `.` and mounts `./Caddyfile`):

```sh
rsync -a --exclude target relay/ <user>@<vps>:shareloom-relay/
ssh <user>@<vps>
cd shareloom-relay
RELAY_DOMAIN=<domain> ACME_EMAIL=<email> docker compose up -d --build
```

## 4. Verify

Wait 90 s, then from your machine:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://<domain>/healthz
curl -s -o /dev/null -w '%{http_code}\n' https://<domain>/speed/ping
```

and on the VPS, in `shareloom-relay/`:

```sh
docker compose logs relay | grep -i quic
```

Expected: `200`, then `204`, and a log line `QAD (QUIC address discovery) listening on …:7842`.
Plan 3 Task 4's `--relay-only` run connects through `https://<domain>`.

## Changing the client limit

`IROH_CLIENT_RX_BPS` caps what each client sends into the relay. A split loom whose worker and head talk
over the relay moves about 840 KB per generated token with gpt-oss 20B (the worker returns the logits),
so the default 2 MiB/s holds it to about 0.4 s per token for the transfer alone. A value above the
members' upload speeds gains nothing; 10 MiB/s (`10485760`) covers home connections. Every relayed byte
also crosses the VPS twice (in and out), against its monthly traffic.

Copy the new `compose.yaml` to the VPS (step 3's `rsync`), then on the VPS, in `shareloom-relay/`:

```sh
echo 'IROH_CLIENT_RX_BPS=10485760' >> .env
docker compose up -d
docker compose exec relay env | grep IROH_CLIENT_RX_BPS
```

Expected: compose recreates the `relay` container (no rebuild), and the last line prints
`IROH_CLIENT_RX_BPS=10485760`. The relay is down for the few seconds the container restarts; clients
reconnect to it on their own.

## Changing the domain

Point the new domain's DNS records at the VPS first, then run step 3 again with the new `RELAY_DOMAIN`.
Caddy gets a certificate for it, and the certificate paths in `compose.yaml` follow `RELAY_DOMAIN`.

## Moving the relay

Move it only when `docs/testing/two-machine-internet-split.md` steps 11–13 say so. The name
`relay.loomshare.app` is compiled into the app as the default, so moving it by DNS moves every installed
app, with no build. Nothing in the app changes. One relay is the design: relays don't forward to each
other, so while two machines are on different hosts the relay path carries nothing between them.

**The new host needs:** x86-64 with KVM (Docker runs there), a public IPv4, Docker Engine with the compose
plugin, and its firewall open as below. Check what happens at the traffic limit before buying: every
relayed byte crosses the host twice. At 840 KB per token, 1 TB is about 595,000 tokens.

**What must come across:**

| Item | Value | If it's missed |
|---|---|---|
| `RELAY_DOMAIN`, `ACME_EMAIL` | old `~/shareloom-relay/.env` | compose refuses to start |
| `IROH_CLIENT_RX_BPS` | `10485760` | falls back to 2 MiB/s: relayed looms slow down, and the move looks like a regression |
| TCP 80, 443 | open | no certificate: the relay and `/speed/*` are down, internet join checks read "Couldn't test" on the speed rows, and Create reads "Couldn't reach the Shareloom server." |
| UDP 7842 | open | QAD is off, silently: the relay works, but apps log `udp_v4 false`, learn no public address, and lose direct paths |
| TCP 22 | open | no shell |
| The certificate | Caddy gets a new one; the `A` record must point at the host first | QAD logs `QAD waiting for …` every 30 s. A failed Let's Encrypt check can also leave a ZeroSSL certificate, which QAD can't find (Troubleshooting) |

### Trial name

1. At the DNS host, add `A relay-next.loomshare.app` → the new IP, TTL 300. Wait until
   `dig +short relay-next.loomshare.app` prints the new IP: Caddy's first certificate check reads it.
2. Copy the running image, so before and after differ only by place, then the files and the settings:
   ```sh
   ssh <user>@<old> docker images                                          # expect shareloom-relay-relay
   ssh <user>@<old> docker save shareloom-relay-relay | ssh <user>@<new> docker load
   rsync -a --exclude target relay/ <user>@<new>:shareloom-relay/
   ssh <user>@<new>
   cd shareloom-relay
   printf 'RELAY_DOMAIN=relay-next.loomshare.app\nACME_EMAIL=<from the old .env>\nIROH_CLIENT_RX_BPS=10485760\n' > .env
   docker compose up -d --no-build
   ```
3. Wait 90 s, then run section 4's checks with the trial name, and:
   ```sh
   docker compose exec relay env | grep IROH_CLIENT_RX_BPS
   ```
   Expected: `200`, `204`, a `QAD … listening` line, and `IROH_CLIENT_RX_BPS=10485760`. Only the app proves
   UDP 7842 from outside (`udp_v4 true`, step 13).

### Cutover

1. `dig +noall +answer relay.loomshare.app A`: note the TTL (300 on 2026-11-01).
2. At the DNS host, point `A relay.loomshare.app` at the new IP.
3. Wait the TTL, until `dig +short relay.loomshare.app` prints the new IP. Let's Encrypt must read the new
   IP: the `Caddyfile` pins no issuer, so a failed check can fall back to ZeroSSL, and QAD can't find that
   certificate (Troubleshooting). Then on the new host, in `shareloom-relay/`, set
   `RELAY_DOMAIN=relay.loomshare.app` in `.env` and run `docker compose up -d`. The certificate paths
   follow `RELAY_DOMAIN`; QAD retries every 30 s.
4. Wait 90 s. From your machine, `curl -s -o /dev/null -w '%{http_code}\n' https://relay.loomshare.app/healthz`
   must print `200`; on the new host, `docker compose logs relay | grep -i quic` must show `QAD … listening`.
   Only then, on the old host: `docker compose stop`. Not `down -v`: the volume holds the certificate that
   rollback needs. Stopping drops the old connections, and apps reconnect by name.
5. Restart the app on both machines, without step 13's two `SHARELOOM_*` overrides. Expected on each:
   `iroh address: +Relay https://relay.loomshare.app/`, `iroh net report: udp_v4 true, …`, the relay ms
   matching step 13, and This machine's speed test finishing.
6. Delete `relay-next` from DNS. Keep the old server, with its containers stopped, for 7 days, then delete
   it; its bill runs until then.

### Rollback

Any time in those 7 days: point `A relay.loomshare.app` back at the old IP, run `docker compose start` on
the old host, wait the TTL, run `docker compose stop` on the new host, and restart the app on both
machines. No app build is involved. After a rollback, delete the new server (and the `relay-next` record,
if it's still there) or keep it for another trial.

## Why the relay runs as uid 0

Caddy runs as root and writes its certificates `0600` in `0700` directories. The image's `relay` user
(uid 10001) can't read them, so QAD would wait forever. `compose.yaml` runs the relay as uid 0 with every
capability dropped (`cap_drop: [ALL]`), `no-new-privileges` and a read-only root filesystem: as the files'
owner, uid 0 reads them without `CAP_DAC_OVERRIDE`, and nothing the relay binds is below 1024.

## Troubleshooting

- **QAD keeps logging "waiting".** If Let's Encrypt fails and Caddy falls back to ZeroSSL, the certificate
  lands under `acme.zerossl.com-v2-dv90/` instead of `acme-v02.api.letsencrypt.org-directory/`. Fix the
  issuer (check `docker compose logs caddy`), or change the two paths in `compose.yaml`.
- **IPv6.** The compose network is IPv4-only, so Docker's userland proxy forwards IPv6 clients on
  `7842/udp` to the container's IPv4 address, and QAD then reports the bridge gateway (`172.x.0.1`) as an
  IPv6 client's public address. Before publishing an `AAAA` record, either enable IPv6 on the network
  (Docker ≥ 27: `networks: { default: { enable_ipv6: true } }` in `compose.yaml`) or leave out the `AAAA`
  record. Afterwards, check that `docker compose logs relay` shows no `[::]:7842` bind error; if it does,
  set `IROH_QUIC_BIND=0.0.0.0:7842`.
