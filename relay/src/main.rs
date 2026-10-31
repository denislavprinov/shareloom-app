use shareloom_relay::iroh::{qad_when_cert_ready, settings_from, spawn_relay_http};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let bind = std::env::var("SPEED_BIND").unwrap_or_else(|_| "0.0.0.0:8080".to_string());
    let settings = settings_from(|k| std::env::var(k).ok());
    let listener = tokio::net::TcpListener::bind(&bind).await?;
    let relay = spawn_relay_http(&settings).await?;
    eprintln!("speed on {bind}, iroh relay on {:?}", relay.http_addr());
    let qad = qad_when_cert_ready(settings);
    axum::serve(listener, shareloom_relay::speed_router())
        .with_graceful_shutdown(shutdown())
        .await?;
    qad.abort();
    relay.shutdown().await?;
    Ok(())
}

async fn shutdown() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut s) = signal(SignalKind::terminate()) {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = term => {}
    }
}
