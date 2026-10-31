pub mod auth;
mod config;
pub mod error;
pub mod lan;
pub mod machine;
pub mod paths;
pub mod runtime;
pub mod tray;
// Every module on a command's path must be `pub`, and the command fn `pub`: the integration test expands
// this macro in another crate (a private path is E0603 "macro `__cmd__…` is private").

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
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .targets([
                    Target::new(TargetKind::Stdout),
                    Target::new(TargetKind::LogDir { file_name: None }),
                ])
                .build(),
        )
        .manage(runtime::RuntimeState::default())
        .manage(lan::beacon::LanState::default())
        .manage(auth::google::GoogleSignIn::default())
        .setup(|app| {
            app.manage(paths::AppPaths::resolve(app.handle())?);
            tray::install(app)?;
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
            if let tauri::RunEvent::Exit = event {
                app.state::<lan::beacon::LanState>().shutdown();
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                tray::show_main(app);
            }
        });
}
