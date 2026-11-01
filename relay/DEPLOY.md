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

> Please create a small VPS (for example Hetzner CX22: 2 vCPU, 4 GB RAM, Ubuntu 24.04, about €4/month)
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
