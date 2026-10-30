//! The ID-token spike: signs in with Google the way the app does and prints the ID token, to try
//! against Firebase's `accounts:signInWithIdp`. Needs `SHARELOOM_GOOGLE_*` in the build environment.
//!
//! cargo run --manifest-path src-tauri/Cargo.toml --example google_token

use shareloom_app_lib::auth::google::{GoogleClient, GoogleError, SIGN_IN_TIMEOUT, sign_in};
use tokio::sync::oneshot;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), GoogleError> {
    let client = GoogleClient::from_build_env().ok_or(GoogleError::NotConfigured)?;
    // Nothing cancels this flow: a dropped sender never ends it.
    let (_, cancel) = oneshot::channel();
    let open = |url: &str| {
        println!("Open this URL and sign in:\n{url}");
        Ok(())
    };
    let id_token = sign_in(&client, open, cancel, SIGN_IN_TIMEOUT).await?;
    println!("{id_token}");
    Ok(())
}
