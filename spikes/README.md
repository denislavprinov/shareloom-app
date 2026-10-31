# Spikes

Throwaway tools for Plan 3's spikes. Each is its own crate, outside the app build (no workspace).

## `iroh-tunnel/` (`sl-spike`)

Spike A (Plan 3 Task 2): llama.cpp RPC through an iroh tunnel on one LAN. Spike B (Task 4) adds
`serve-http` and `client-http`.

### Build

```sh
cargo build --release --manifest-path spikes/iroh-tunnel/Cargo.toml
spikes/iroh-tunnel/target/release/sl-spike --help    # worker, head, same-key, serve-http, client-http
cargo test --release --manifest-path spikes/iroh-tunnel/Cargo.toml   # the key-file and SSE tests
```

The dependencies are pinned exactly (`iroh 1.3.0`, `iroh-mdns-address-lookup 0.6.0`, `tokio 1.53.3`, …) and
`Cargo.lock` is kept. It builds with the repo's toolchain (`rust-toolchain.toml`, 1.99.1). The lock also holds
iroh's own dependencies (`iroh-relay`, `iroh-base`, `iroh-dns`, `noq`, `noq-proto`, `noq-udp`) at 1.3.0; the results
below were recorded before that, with those crates at 1.4.1 (`noq*` 1.4.0), against a relay built the same way
(`iroh-relay` 1.3.0), and weren't repeated.

Every subcommand except `client-http` takes `--key-file F`: the 32 raw secret-key bytes, the same format as the app's `node.key`.
A missing file is created with a new key (mode 0600); a file of any other length is an error. Key files are
secret keys: keep them in a `mktemp -d` dir outside the repo (`*.key` is ignored here anyway).

The lan endpoint is built as Task 8 will build it: `presets::Minimal`, relay disabled, portmapper disabled,
mDNS address lookup with service name `shareloom-lan`, ALPN `shareloom/rpc/1`. It never calls `ep.online()`
(that waits for a relay and never returns without one).

### Engine binaries

On macOS the sidecars find their dylibs only in their own dir. Copy the executables and the libs into one
scratch dir, so `src-tauri/binaries/` stays as `npm run sidecars` left it:

```sh
E=$(mktemp -d)
cp src-tauri/binaries/shareloom-*-aarch64-apple-darwin src-tauri/binaries/lib/* "$E"/
```

(Or `cd src-tauri/binaries && cp lib/* .`, and afterwards
`node scripts/sidecars/fetch-sidecars.mjs --target aarch64-apple-darwin` to remove the copies.)

### `worker` (machine B)

```sh
"$E"/shareloom-rpc-server-aarch64-apple-darwin -H 127.0.0.1 -p 50052 -c
sl-spike worker --rpc-port 50052 --key-file "$K"/b.key
```

Prints `node id <64 hex>`. For each accepted connection it prints one line per path,
`accepted <head id> <addr> ip=… relay=… selected=… rtt=…`, and pipes every bi-stream to
`127.0.0.1:<rpc-port>`. Ctrl-C stops it.

### `head` (machine A)

```sh
sl-spike head --peer <B node id> --listen 127.0.0.1:50060 --key-file "$K"/a.key
"$E"/shareloom-llama-server-aarch64-apple-darwin --rpc 127.0.0.1:50060 --list-devices
```

Dials the worker by node id only (mDNS resolves the addresses; 10 s timeout), prints its paths
(`head <worker id> <addr> …`), then `listening 127.0.0.1:50060`, and opens one bi-stream for each TCP
connection it accepts. `--rpc` must come before `--list-devices` and `-dev`, which act at parse time.

### `same-key`

A's side binds the lan endpoint and a second endpoint with the same key (relay disabled, ALPN
`shareloom/spike/1`, no mDNS); each echoes the first bi-stream of every connection:

```sh
sl-spike same-key --key-file "$K"/a.key
```

It prints `node id <A id>`, then the second endpoint's `EndpointAddr` as one JSON line (it waits up to 5 s
for an IP address), then `accepted <alpn> from <id>` for every connection.

B's side binds one lan endpoint and dials A twice: the JSON address with `shareloom/spike/1`, then the node
id with `shareloom/rpc/1` (id only: mDNS resolves it). `--id-first` swaps the order:

```sh
sl-spike same-key --key-file "$K"/b.key --dial-addr '<EndpointAddr JSON>' --dial-id <A node id> [--id-first]
```

Each dial connects, sends `ping` on a bi-stream and expects it echoed, within 10 s. It prints
`ok <alpn> <remote id>` or `failed <alpn>: <error>` for each dial, then the paths of each connection, and
exits 1 if either dial failed.

### `serve-http` (machine B)

```sh
"$E"/shareloom-llama-server-aarch64-apple-darwin -m <model>.gguf -c 8192 -np 1 --host 127.0.0.1 --port 8091
sl-spike serve-http --llama-port 8091 --relay https://<relay domain> --key-file "$K"/b.key
```

The internet endpoint: `presets::Minimal`, the `--relay` URL as the only relay (`RelayMode::custom`), no
address lookup, ALPN `shareloom/http/1`. A plain `http://` URL works for a local relay (Task 3's
`IROH_RELAY_BIND=127.0.0.1:3340 SPEED_BIND=127.0.0.1:8787`). It waits up to 10 s for the relay
(`ep.online()`), then prints its `EndpointAddr` as one JSON line,
`{"id":"<64 hex>","addrs":[{"Relay":"…/"},{"Ip":"…"}]}`; printed earlier, the address could lack the relay
URL. Every bi-stream of each accepted connection is piped to `127.0.0.1:<llama-port>`, with one
`accepted <client id> <addr> …` line per path. Ctrl-C or SIGTERM stops it.

### `client-http` (machine A)

```sh
sl-spike client-http --peer '<EndpointAddr JSON>' --relay https://<relay domain> --prompt "Count from 1 to 50." --runs 5 [--relay-only]
```

A fresh key per process; `--relay-only` builds the endpoint with `clear_ip_transports()`, so everything
goes through the relay. Each run dials a new connection, opens one bi-stream and sends HTTP/1.1
`POST /v1/chat/completions` with `{"model":"x","stream":true,"messages":[{"role":"user","content":<prompt>}]}`.
It prints one line per run, then the means (ms, ms, tok/s):

```
run <n> ttfb=…ms ttft=…ms chunks=… reasoning=… tok/s=… path@first-byte=<addr> rtt=…ms path@+10s=<addr> rtt=…ms
mean ttfb=… ttft=… tok/s=…
```

- `ttfb`: until the response headers, the counterpart of curl's `%{time_starttransfer}`.
- `ttft`: until the first chunk with a non-empty `choices[0].delta.content`. llama-server puts a thinking
  model's thought in `delta.reasoning_content`; those chunks are counted apart (`reasoning`) and don't end
  TTFT, so with Qwen3 `ttft` includes the whole thought. Compare `ttfb` with the curl baseline.
- `chunks`: content chunks until `data: [DONE]`; `tok/s`: the content chunks after the first, over the time
  from the first to the last.
- The paths: the selected path when the headers arrive and 10 s later. The connection stays open until the
  second sample even when the answer ended sooner.

The baseline, straight to llama-server on B:

```sh
curl -N -w '%{time_starttransfer}\n' http://127.0.0.1:8091/v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"model":"x","stream":true,"messages":[{"role":"user","content":"Count from 1 to 50."}]}'
```

## Results: Spike A, 2026-10-31

One Mac only: an Apple M5 MacBook Pro (16 GB, macOS 26.6.2) on Wi-Fi (`en0`, 192.168.68.79/22), from a
headless terminal session, no Local Network prompt. Two processes with two key files stood in for A and B.
Lan splitting stays **go** per the owner; two endpoints with one key is **no-go**.

### Tunnel and device list (Steps 2 and 3, one Mac)

`shareloom-rpc-server-aarch64-apple-darwin -H 127.0.0.1 -p 50052` (no `-c`: no model was loaded), then
`sl-spike worker --rpc-port 50052`, then `sl-spike head --peer <worker id> --listen 127.0.0.1:50060`. The head
found the worker by node id via mDNS at once. Paths, one on each side:

```
head c987ad8026a0cebfa2caa51cd43503cba836685b7895f37184f1173ce9aafead ip:192.168.68.79:52605 ip=true relay=false selected=true rtt=1.6665ms
accepted 6e4fce94a166ed8415d97e5c7e0b04d7636a22b09c22c553d562d4c033490008 ip:192.168.68.79:52424 ip=true relay=false selected=true rtt=517.618µs
```

Only the private Wi-Fi address, no relay. (The Mac's `utun` VPN interfaces have no IPv4 address, and no
other path showed up.)

`shareloom-llama-server-aarch64-apple-darwin --rpc 127.0.0.1:50060 --list-devices` exited 0 and printed:

```
Available devices:
  MTL0: Apple M5 (12124 MiB, 12123 MiB free)
  BLAS: Accelerate (0 MiB, 0 MiB free)
  RPC0: 127.0.0.1:50060 (12124 MiB, 12123 MiB free)
```

The `-dev` names are `MTL0`, `BLAS` and `RPC0`, in that order; `RPC0` reports the Mac's own Metal memory
through the tunnel. The rpc-server logged `Starting RPC server v8.0.0`, `endpoint : 127.0.0.1:50052`,
`local cache : n/a`, `Devices: MTL0: Apple M5 (12124 MiB, 12123 MiB free)` and
`transport : TCP (RDMA auto-negotiate enabled)`; `--list-devices` opened two RPC connections (two
bi-streams), each `Accepted client connection` … `Client connection closed`.

### Two endpoints with one key (Step 6, one Mac)

A's lan endpoint listened on `:54324` (found by mDNS); the second endpoint printed
`{"id":"6e4fce94a166ed8415d97e5c7e0b04d7636a22b09c22c553d562d4c033490008","addrs":[{"Ip":"192.168.68.79:49486"}]}`.
Both bind, and each accepts its own ALPN when B dials it first. The second dial in the same B process
always failed, in both orders, 3 runs each:

```
addr first:  ok shareloom/spike/1 6e4fce94…0008
             failed shareloom/rpc/1: aborted by peer: the cryptographic handshake failed: error 120: peer doesn't support any known protocol
id first:    ok shareloom/rpc/1 6e4fce94…0008
             failed shareloom/spike/1: aborted by peer: the cryptographic handshake failed: error 120: peer doesn't support any known protocol
```

A logged `accepted` only for the first dial each time. The failing handshake reached the endpoint that
doesn't offer that ALPN: B keeps one path per remote id and reuses it, even when the second dial carries an
explicit address. So a peer that knows both of A's endpoints can reach only one of them. **No-go:** Task 8
uses one endpoint and checks the mode per connection.

### Not run on hardware yet

Everything that needs two machines:
- the direct-TCP baseline (`ggml-rpc-server -H <B's LAN IP> -p 50053 -c`, Step 2) and the private-address
  check between two machines (Step 3);
- `llama-bench` with `qwen3-8b-q4km`, tunnel vs direct, pp512 and tg128, and the `llama-server` load times
  with the `-c` cache cold and warm (Step 4);
- the split flags `-dev <A dev>,RPC0 -ts 3,1 -ngl all --fit off` on a GPU head and `-ngl <L-h> -dev RPC0 -ts 1`
  on a CPU-only head, and whether the output layer counts in the split (Step 5);
- each catalogue model split over the tunnel, 32 tokens via `/v1/chat/completions` (Step 7);
- the go/no-go numbers (80 % of direct tg128, 70 % of pp512) and, if needed, the retry with a larger QUIC
  stream receive window (Step 8).

## Results: Spike B, 2026-10-31 (loopback only)

The same Mac, everything on it: Task 3's relay (`IROH_RELAY_BIND=127.0.0.1:3340 SPEED_BIND=127.0.0.1:8787`,
plain HTTP, QAD off), `shareloom-llama-server-aarch64-apple-darwin -m Qwen3-0.6B-Q8_0.gguf -c 8192 -np 1
--host 127.0.0.1 --port 8091` (Metal, default reasoning settings), `serve-http --llama-port 8091 --relay
http://127.0.0.1:3340`, and `client-http` with "Count from 1 to 50.", 5 runs per mode. Every path is local,
so the numbers say nothing about real networks. Streaming over iroh stays **go** per the owner.

### Address (Step 1)

`serve-http` printed its address about 3 s after it started (the wait for `ep.online()`):

```
{"id":"9c04b09de49a7f2279cc14629516574c85de0ce4b39aa2973d5fd423899ed8ca","addrs":[{"Relay":"http://127.0.0.1:3340/"},{"Ip":"192.168.68.79:64636"}]}
```

147 bytes: the relay URL and one IPv4 address. `https://relay.shareloom.app/` would add 6 bytes, and each
further IPv4 address about 30.

### Streaming (Steps 2 and 3, loopback)

| Mode | ttfb, mean (range) | ttft, mean (range) | content chunks | reasoning chunks | tok/s, mean | Path at the first byte and at +10 s |
|---|---|---|---|---|---|---|
| default | 23.2 ms (1.8–33.8) | 4654 ms (3905–5049) | 88–452 | 604–777 | 143.4 | `ip:192.168.68.79:64636`, rtt 0.4–1.9 ms |
| `--relay-only` | 34.0 ms (21.6–71.3) | 7349 ms (3331–17452) | 97–445 | 512–2377 | 139.2 | `relay:http://127.0.0.1:3340/`, rtt 0.2–2.1 ms |
| curl to port 8091 | 32.5 ms (5.4–82.5) | – | – | – | – | – |

The curl row is `time_starttransfer` (Step 2's command, five times); the whole answers took 3.2–12.8 s.
`serve-http` logged one `accepted` line per run, on the same path as the client
(`ip:192.168.68.79:53375 … selected=true`, or `relay:http://127.0.0.1:3340/ … selected=true`).

- Both modes streamed far more than 10 content chunks. `--relay-only` stayed on the relay; the default
  client was on the direct path already at the first byte (the address carries the IP), so there was no
  relay-to-direct move to watch on one host.
- The time to the headers through the tunnel is within the curl baseline's noise in both modes.
- TTFT is the length of Qwen3's thought: 512–2377 `reasoning_content` chunks came before the first
  content (relay-only run 4: 2377 chunks, 17.5 s). The thought's length varies run to run.
- The prompt did not appear in llama-server's log (default verbosity).

### Not run on hardware yet

Everything across networks (Steps 1–4): `llama-server` with Qwen3-8B-Q4_K_M on machine B at home and the
deployed relay, machine A on a phone hotspot, the RTT to the relay and between A and B, the relay-to-direct
move within 10 s and the NAT types, and the go/no-go numbers (direct TTFT ≤ baseline + 150 ms + RTT(A,B),
relay-only TTFT ≤ baseline + 500 ms + 2×RTT(relay), ≥ 10 chunks).
