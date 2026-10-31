//! The speed test against the Shareloom relay: latency, then download, then upload.
//! A speed the relay didn't measure is an error, never `0 Mbps`: a `0` would read as a real result.

use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use futures_util::{Stream, StreamExt, stream};
use reqwest::{Body, Client};
use serde::Serialize;

use crate::config::relay_base_url;
use crate::error::CommandError;

const UNREACHABLE: &str = "Couldn't reach the Shareloom relay";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Bounds each ping, so a relay that accepts but never answers can't stall the test.
const PING_TIMEOUT: Duration = Duration::from_secs(5);
const CHUNK: usize = 64 * 1024;

/// What the webview gets from `speed_test`: `{ downMbps, upMbps, latencyMs }`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeedResult {
    pub down_mbps: f64,
    pub up_mbps: f64,
    pub latency_ms: f64,
}

/// How much one run transfers: `down_bytes` and `up_bytes` are per stream, `phase_limit` caps the
/// download and the upload separately.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpeedPlan {
    pub streams: usize,
    pub down_bytes: u64,
    pub up_bytes: u64,
    pub phase_limit: Duration,
    pub ping_samples: usize,
}

impl Default for SpeedPlan {
    fn default() -> Self {
        Self {
            streams: 4,
            down_bytes: 25 << 20,
            up_bytes: 8 << 20,
            phase_limit: Duration::from_secs(8),
            ping_samples: 6,
        }
    }
}

#[tauri::command]
pub async fn speed_test() -> Result<SpeedResult, CommandError> {
    Ok(run_speed_test(&relay_base_url(), &SpeedPlan::default()).await?)
}

/// Latency, download and upload against the relay at `base` (no trailing `/`).
pub async fn run_speed_test(base: &str, plan: &SpeedPlan) -> Result<SpeedResult, String> {
    let client = Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;
    let latency_ms = latency(&client, base, plan.ping_samples).await?;
    let down_mbps = download(&client, base, plan).await?;
    let up_mbps = upload(&client, base, plan).await?;
    Ok(SpeedResult {
        down_mbps,
        up_mbps,
        latency_ms,
    })
}

/// `samples` sequential pings; the first warms the connection up and isn't counted.
async fn latency(client: &Client, base: &str, samples: usize) -> Result<f64, String> {
    let url = format!("{base}/speed/ping");
    if let Err(e) = ping(client, &url).await {
        log::warn!("speed test: relay ping failed: {e}");
        return Err(UNREACHABLE.to_owned());
    }
    let mut good = Vec::with_capacity(samples);
    for _ in 1..samples {
        if let Ok(rtt) = ping(client, &url).await {
            good.push(rtt);
        }
    }
    if good.is_empty() {
        return Err(UNREACHABLE.to_owned());
    }
    Ok(median_ms(&good))
}

async fn ping(client: &Client, url: &str) -> Result<Duration, reqwest::Error> {
    let start = Instant::now();
    let resp = client
        .get(url)
        .timeout(PING_TIMEOUT)
        .send()
        .await?
        .error_for_status()?;
    resp.bytes().await?;
    Ok(start.elapsed())
}

/// `streams` parallel downloads of `down_bytes` each, counted as the body arrives.
async fn download(client: &Client, base: &str, plan: &SpeedPlan) -> Result<f64, String> {
    let url = format!("{base}/speed/down?bytes={}", plan.down_bytes);
    let total = AtomicU64::new(0);
    let (url, counter) = (&url, &total);
    let requests = (0..plan.streams).map(move |_| async move {
        let resp = client.get(url).send().await?.error_for_status()?;
        let mut body = resp.bytes_stream();
        while let Some(chunk) = body.next().await {
            counter.fetch_add(chunk?.len() as u64, Relaxed);
        }
        Ok::<_, reqwest::Error>(())
    });
    phase("download", plan.phase_limit, &total, requests).await
}

/// `streams` parallel uploads of `up_bytes` each, counted as the body is handed to the connection.
async fn upload(client: &Client, base: &str, plan: &SpeedPlan) -> Result<f64, String> {
    let url = format!("{base}/speed/up");
    let total = Arc::new(AtomicU64::new(0));
    let requests = (0..plan.streams).map(|_| {
        let body = Body::wrap_stream(chunks(plan.up_bytes, Arc::clone(&total)));
        let request = client.post(&url).body(body);
        async move {
            request.send().await?.error_for_status()?;
            Ok::<_, reqwest::Error>(())
        }
    });
    phase("upload", plan.phase_limit, &total, requests).await
}

/// `bytes` of zeros in 64 KiB chunks, adding each chunk's length to `counter` as it is yielded.
fn chunks(
    bytes: u64,
    counter: Arc<AtomicU64>,
) -> impl Stream<Item = Result<Vec<u8>, std::io::Error>> + Send + 'static {
    let full = bytes / CHUNK as u64;
    let rest = (bytes % CHUNK as u64) as usize;
    let sizes = (0..full).map(|_| CHUNK).chain((rest > 0).then_some(rest));
    stream::iter(sizes).map(move |len| {
        counter.fetch_add(len as u64, Relaxed);
        Ok(vec![0; len])
    })
}

/// Runs a phase's requests until they all finish or `limit` passes, then reports the speed. Nothing
/// counted, or every request failed before the limit, is the relay's fault, not a speed of `0`.
async fn phase<F>(
    name: &str,
    limit: Duration,
    total: &AtomicU64,
    requests: impl Iterator<Item = F>,
) -> Result<f64, String>
where
    F: Future<Output = Result<(), reqwest::Error>>,
{
    let start = Instant::now();
    let finished = tokio::time::timeout(limit, join_all(requests)).await;
    let elapsed = start.elapsed();
    let bytes = total.load(Relaxed);
    // `Err` is the time cap: requests still in flight were stopped, which isn't a failure.
    if let Ok(results) = &finished
        && results.iter().all(Result::is_err)
    {
        if let Some(Err(e)) = results.first() {
            log::warn!("speed test: every {name} request failed, the first with: {e}");
        }
        return Err(UNREACHABLE.to_owned());
    }
    if bytes == 0 {
        log::warn!("speed test: {name} counted no bytes");
        return Err(UNREACHABLE.to_owned());
    }
    Ok(mbps(bytes, elapsed))
}

/// Megabits per second, rounded to 0.1; `0` when no time passed.
fn mbps(bytes: u64, elapsed: Duration) -> f64 {
    let secs = elapsed.as_secs_f64();
    if secs <= 0.0 {
        return 0.0;
    }
    (bytes as f64 * 8.0 / secs / 1e6 * 10.0).round() / 10.0
}

/// The median in whole milliseconds; the mean of the middle two for an even count.
fn median_ms(samples: &[Duration]) -> f64 {
    let mut sorted = samples.to_vec();
    sorted.sort_unstable();
    let mid = sorted.len() / 2;
    let median = match sorted.len() {
        0 => Duration::ZERO,
        n if n.is_multiple_of(2) => (sorted[mid - 1] + sorted[mid]) / 2,
        _ => sorted[mid],
    };
    (median.as_secs_f64() * 1000.0).round()
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use axum::Router;
    use axum::http::StatusCode;
    use axum::routing::get;

    use super::*;

    #[test]
    fn mbps_rounds_to_tenths() {
        assert_eq!(mbps(12_500_000, Duration::from_secs(1)), 100.0);
        assert_eq!(mbps(1_000, Duration::from_millis(80)), 0.1);
    }

    #[test]
    fn mbps_zero_elapsed_is_zero() {
        assert_eq!(mbps(5, Duration::ZERO), 0.0);
    }

    #[test]
    fn median_odd_and_even() {
        let ms = |v: &[u64]| {
            v.iter()
                .map(|&m| Duration::from_millis(m))
                .collect::<Vec<_>>()
        };
        assert_eq!(median_ms(&ms(&[30, 10, 20])), 20.0);
        assert_eq!(median_ms(&ms(&[10, 20, 30, 40])), 25.0);
    }

    #[test]
    fn result_uses_the_contract_keys() {
        let r = SpeedResult {
            down_mbps: 1.5,
            up_mbps: 0.5,
            latency_ms: 20.0,
        };
        assert_eq!(
            serde_json::to_value(r).unwrap(),
            serde_json::json!({ "downMbps": 1.5, "upMbps": 0.5, "latencyMs": 20.0 })
        );
    }

    /// Serves `router` on an ephemeral port and returns its base URL.
    async fn serve(router: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        base
    }

    fn small_plan() -> SpeedPlan {
        SpeedPlan {
            streams: 2,
            down_bytes: 1 << 20,
            up_bytes: 1 << 20,
            phase_limit: Duration::from_secs(2),
            ping_samples: 3,
        }
    }

    #[tokio::test]
    async fn measures_against_local_relay() {
        let base = serve(shareloom_relay::speed_router()).await;
        let r = run_speed_test(&base, &small_plan()).await.unwrap();
        assert!(r.down_mbps > 0.0, "{r:?}");
        assert!(r.up_mbps > 0.0, "{r:?}");
        assert!(r.latency_ms < 100.0, "{r:?}");
    }

    #[tokio::test]
    async fn unreachable_relay_errors_fast() {
        let start = Instant::now();
        let err = tokio::time::timeout(
            Duration::from_secs(6),
            run_speed_test("http://127.0.0.1:9", &SpeedPlan::default()),
        )
        .await
        .expect("errors within 6 s")
        .unwrap_err();
        assert!(start.elapsed() < Duration::from_secs(6));
        assert!(err.contains("relay"), "{err}");
    }

    #[tokio::test]
    async fn failed_transfers_are_errors_not_zero_speeds() {
        let router = Router::new()
            .route("/speed/ping", get(|| async { StatusCode::NO_CONTENT }))
            .route(
                "/speed/down",
                get(|| async { StatusCode::INTERNAL_SERVER_ERROR }),
            );
        let base = serve(router).await;
        let err = run_speed_test(&base, &small_plan()).await.unwrap_err();
        assert!(err.contains("relay"), "{err}");
    }
}
