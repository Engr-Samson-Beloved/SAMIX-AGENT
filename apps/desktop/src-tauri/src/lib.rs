//! SAMIX Agent desktop host.
//!
//! The Rust layer owns exactly three things: the window and tray, native
//! integration (global hotkey, single instance), and supervision of the Node
//! agent core. It contains no agent logic — that lives in `@samix/core`
//! (ADR-0001), so the reasoning layer stays in one language and one process.

mod autostart;
mod sidecar;
mod tray;

use serde_json::{json, Value};
use tauri::{Emitter, Listener, Manager, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use sidecar::{Sidecar, UI_CORE_STATUS_CHANNEL, UI_EVENT_CHANNEL};

/// The single IPC command exposed to the webview.
///
/// Spec §75 forbids a generic native escape hatch. This is deliberately not
/// `run_command(cmd)`: it forwards a *named method* to the core, whose closed
/// method set is validated there against a Zod schema. The webview cannot reach
/// the filesystem, spawn a process, or invoke a tool directly — it can only ask
/// the agent to do something the agent already knows how to do.
#[tauri::command]
async fn samix_request(
    app: tauri::AppHandle,
    method: String,
    params: Value,
) -> Result<Value, String> {
    // The core's protocol is blocking-per-request, so it runs off the async
    // runtime and the UI thread is never held up (spec §76). `app` is moved into
    // the closure and the state is resolved there — borrowing it out here would
    // not outlive the spawned task.
    tauri::async_runtime::spawn_blocking(move || {
        let sidecar = app.state::<Sidecar>();
        sidecar.request(method, params)
    })
    .await
    .map_err(|e| format!("request task failed: {e}"))?
}

const GOOGLE_KEY_SERVICE: &str = "tech.samix.agent";
const GOOGLE_KEY_USER: &str = "google.apiKey";
const FREEMODEL_KEY_USER: &str = "freemodel.apiKey";

fn google_key_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(GOOGLE_KEY_SERVICE, GOOGLE_KEY_USER)
        .map_err(|error| format!("Could not open the system credential store: {error}"))
}

fn freemodel_key_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(GOOGLE_KEY_SERVICE, FREEMODEL_KEY_USER)
        .map_err(|error| format!("Could not open the system credential store: {error}"))
}

#[tauri::command]
async fn samix_google_key_configured(app: tauri::AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let value = match google_key_entry()?.get_password() {
            Ok(value) => value,
            Err(keyring::Error::NoEntry) => return Ok(false),
            Err(error) => {
                return Err(format!(
                    "Could not read the system credential store: {error}"
                ))
            }
        };
        app.state::<Sidecar>()
            .request("secrets.google.set".into(), json!({ "value": value }))?;
        Ok(true)
    })
    .await
    .map_err(|error| format!("credential task failed: {error}"))?
}

#[tauri::command]
async fn samix_google_key_set(app: tauri::AppHandle, value: String) -> Result<(), String> {
    let value = value.trim().to_owned();
    if value.len() < 8 || value.len() > 512 || value.contains('\0') {
        return Err("Enter a valid Google AI API key.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        google_key_entry()?.set_password(&value).map_err(|error| {
            format!("Could not save the key in the system credential store: {error}")
        })?;
        app.state::<Sidecar>()
            .request("secrets.google.set".into(), json!({ "value": value }))?;
        Ok(())
    })
    .await
    .map_err(|error| format!("credential task failed: {error}"))?
}

#[tauri::command]
async fn samix_google_key_delete(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        match google_key_entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(error) => {
                return Err(format!(
                    "Could not remove the key from the system credential store: {error}"
                ))
            }
        }
        app.state::<Sidecar>()
            .request("secrets.google.delete".into(), json!({}))?;
        Ok(())
    })
    .await
    .map_err(|error| format!("credential task failed: {error}"))?
}

#[tauri::command]
async fn samix_freemodel_key_configured(app: tauri::AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let value = match freemodel_key_entry()?.get_password() {
            Ok(value) => value,
            Err(keyring::Error::NoEntry) => return Ok(false),
            Err(error) => {
                return Err(format!(
                    "Could not read the system credential store: {error}"
                ))
            }
        };
        app.state::<Sidecar>()
            .request("secrets.freemodel.set".into(), json!({ "value": value }))?;
        Ok(true)
    })
    .await
    .map_err(|error| format!("credential task failed: {error}"))?
}

#[tauri::command]
async fn samix_freemodel_key_set(app: tauri::AppHandle, value: String) -> Result<(), String> {
    let value = value.trim().to_owned();
    if value.len() < 8 || value.len() > 512 || value.contains('\0') || !value.starts_with("fm_") {
        return Err("Enter a valid FreeModel API key beginning with fm_.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        freemodel_key_entry()?
            .set_password(&value)
            .map_err(|error| {
                format!("Could not save the key in the system credential store: {error}")
            })?;
        app.state::<Sidecar>()
            .request("secrets.freemodel.set".into(), json!({ "value": value }))?;
        Ok(())
    })
    .await
    .map_err(|error| format!("credential task failed: {error}"))?
}

#[tauri::command]
async fn samix_freemodel_key_delete(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        match freemodel_key_entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(error) => {
                return Err(format!(
                    "Could not remove the key from the system credential store: {error}"
                ))
            }
        }
        app.state::<Sidecar>()
            .request("secrets.freemodel.delete".into(), json!({}))?;
        Ok(())
    })
    .await
    .map_err(|error| format!("credential task failed: {error}"))?
}

#[tauri::command]
async fn samix_start_at_login_status() -> Result<autostart::StartAtLoginStatus, String> {
    tauri::async_runtime::spawn_blocking(autostart::status)
        .await
        .map_err(|error| format!("login item status task failed: {error}"))?
}

#[tauri::command]
async fn samix_start_at_login_set(enabled: bool) -> Result<autostart::StartAtLoginStatus, String> {
    tauri::async_runtime::spawn_blocking(move || autostart::set_enabled(enabled))
        .await
        .map_err(|error| format!("login item update task failed: {error}"))?
}

#[tauri::command]
async fn samix_open_login_items_settings() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(autostart::open_login_items_settings)
        .await
        .map_err(|error| format!("Login Items settings task failed: {error}"))?
}

#[tauri::command]
async fn samix_open_accessibility_settings() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("/usr/bin/open")
                .args(["-a", "System Settings"])
                .spawn()
                .map(|_| ())
                .map_err(|error| format!("Could not open macOS System Settings: {error}"))
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err("macOS Accessibility settings are only available on macOS.".into())
        }
    })
    .await
    .map_err(|error| format!("Accessibility settings task failed: {error}"))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // A second launch focuses the existing window instead of starting a
        // second agent. Two agents driving one desktop would be a correctness
        // hazard, not just an annoyance.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            tray::show_window(app);
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(Sidecar::new())
        .invoke_handler(tauri::generate_handler![
            samix_request,
            samix_google_key_configured,
            samix_google_key_set,
            samix_google_key_delete,
            samix_freemodel_key_configured,
            samix_freemodel_key_set,
            samix_freemodel_key_delete,
            samix_start_at_login_status,
            samix_start_at_login_set,
            samix_open_login_items_settings,
            samix_open_accessibility_settings
        ])
        .setup(|app| {
            let handle = app.handle().clone();

            #[cfg(target_os = "macos")]
            {
                // SAMIX lives in the menu bar and as an ambient launcher, not
                // as a permanent Dock icon or ordinary application window.
                app.handle()
                    .set_activation_policy(tauri::ActivationPolicy::Accessory)?;
                app.handle().set_dock_visibility(false)?;
            }

            tray::create(&handle)?;

            // Start the core before wiring the hotkey, so a hotkey press can
            // never reach a core that is not listening yet.
            if let Err(error) = app.state::<Sidecar>().start(&handle) {
                eprintln!("[host] {error}");
                let _ = handle.emit(
                    UI_CORE_STATUS_CHANNEL,
                    json!({ "status": "failed", "detail": error }),
                );
            } else {
                let _ = handle.emit(UI_CORE_STATUS_CHANNEL, json!({ "status": "running" }));
            }

            register_hotkey(&handle);
            mirror_state_to_tray(&handle);

            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing hides to tray; the agent keeps running (spec §35).
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("error building SAMIX Agent")
        .run(|app, event| match event {
            // A LaunchServices open is a request to interact with SAMIX. Make
            // the mist visible after the WebView/event loop is ready so the
            // first cold launch cannot leave a live sidecar behind an
            // invisible window.
            tauri::RunEvent::Ready => tray::show_window(app),
            tauri::RunEvent::ExitRequested { .. } => {
                // Never leave an orphaned core with the ability to drive the
                // user's desktop.
                if let Some(sidecar) = app.try_state::<Sidecar>() {
                    sidecar.stop();
                }
            }
            _ => {}
        });
}

/// Register the emergency-stop / wake hotkey (spec §33, §34).
///
/// Phase 1 wires the emergency stop, which is the half that matters for safety.
/// Wake-to-listen arrives with the microphone in Phase 2.
fn register_hotkey(app: &tauri::AppHandle) {
    let shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space);
    let handle = app.clone();

    let result = app
        .global_shortcut()
        .on_shortcut(shortcut, move |_app, _shortcut, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            request_stop(&handle);
            tray::show_window(&handle);
        });

    if let Err(error) = result {
        // Another application may already own the combination. Degrade rather
        // than refusing to launch — the in-app Stop button still works.
        eprintln!("[host] could not register the global hotkey: {error}");
    }
}

pub fn request_stop<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _ = app
            .state::<Sidecar>()
            .request("agent.emergencyStop".into(), json!({}));
    });
}

/// Keep the tray tooltip in step with the agent's state.
fn mirror_state_to_tray(app: &tauri::AppHandle) {
    let handle = app.clone();
    app.listen(UI_EVENT_CHANNEL, move |event| {
        let Ok(payload) = serde_json::from_str::<Value>(event.payload()) else {
            return;
        };
        if payload.get("type").and_then(Value::as_str) == Some("agent.state.changed") {
            if let Some(state) = payload.get("to").and_then(Value::as_str) {
                tray::set_state(&handle, state);
            }
        }
    });
}
