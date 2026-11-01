pub mod auth;
mod config;
pub mod error;
pub mod lan;
pub mod logging;
pub mod machine;
pub mod paths;
pub mod runtime;
pub mod tray;
// Every module on a command's path must be `pub`, and the command fn `pub`: the integration test expands
// this macro in another crate (a private path is E0603 "macro `__cmd__…` is private").

use std::sync::Arc;

use tauri::{Manager, WindowEvent};
use tauri_plugin_log::{Target, TargetKind};

/// The one list of commands, used by `run()` and by `tests/ipc_contract.rs`. Plans 2 and 3 append to it.
/// Every command in it is generic over `R: tauri::Runtime` (`AppHandle<R>`, not bare `AppHandle`), or the
/// mock-runtime tests fail with E0277 `AppHandle: CommandArg<'_, MockRuntime>`.
#[macro_export]
macro_rules! app_handlers {
    () => {
        ::tauri::generate_handler![
            $crate::machine::machine_identity,
            $crate::runtime::runtime_sync,
            $crate::runtime::runtime_status,
            $crate::runtime::endpoint_info,
            $crate::runtime::model_delete,
            $crate::auth::google::google_sign_in,
            $crate::machine::speed::speed_test,
            $crate::machine::probe::machine_probe,
            $crate::machine::disk::model_disk_usage,
            $crate::lan::beacon::lan_announce,
            $crate::lan::beacon::lan_scan,
        ]
    };
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Single instance goes first: a second launch focuses the running window and exits.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            tray::show_main(app)
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(
            logging::LEVELS
                .iter()
                .fold(
                    tauri_plugin_log::Builder::new().level(log::LevelFilter::Info),
                    |builder, &(target, level)| builder.level_for(target, level),
                )
                .max_file_size(logging::LOG_MAX_FILE_SIZE)
                .targets([
                    Target::new(TargetKind::Stdout),
                    Target::new(TargetKind::LogDir { file_name: None }),
                ])
                .build(),
        )
        .plugin(tauri_plugin_process::init())
        .manage(lan::beacon::LanState::default())
        .manage(auth::google::GoogleSignIn::default())
        .setup(|app| {
            app.manage(paths::AppPaths::resolve(app.handle())?);
            // Reads `AppPaths`; its background work keeps running on the async runtime.
            let runtime =
                tauri::async_runtime::block_on(runtime::Runtime::start(app.handle().clone()))?;
            app.manage(runtime);
            tray::install(app)?;
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;
            Ok(())
        })
        // Closing the main window hides it; Shareloom keeps running in the tray.
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event
                && window.label() == "main"
            {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(app_handlers!())
        .build(tauri::generate_context!())
        .expect("error while building Shareloom")
        .run(|app, event| {
            // Unregisters the beacons: the daemon sends goodbye packets before the process ends.
            // Flushes the usage counters and stops the runners (at most 6 s), then kills every engine
            // process left: the app can end without running their destructors.
            if let tauri::RunEvent::Exit = event {
                app.state::<lan::beacon::LanState>().shutdown();
                if let Some(runtime) = app.try_state::<Arc<runtime::Runtime>>() {
                    let runtime = runtime.inner().clone();
                    tauri::async_runtime::block_on(async move { runtime.shutdown().await });
                }
                runtime::sidecar::kill_all();
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                tray::show_main(app);
            }
        });
}
