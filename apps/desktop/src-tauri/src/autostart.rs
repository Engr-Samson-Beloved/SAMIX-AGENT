//! macOS login startup through Apple's ServiceManagement framework.
//!
//! SAMIX is the login item itself; it does not install a separate shell script
//! or LaunchAgent in the user's home directory. macOS 13+ owns the item and
//! exposes approval state in System Settings → General → Login Items.

use serde::Serialize;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StartAtLoginStatus {
    pub supported: bool,
    pub enabled: bool,
    pub approval_needed: bool,
    pub app_not_found: bool,
}

const UNSUPPORTED: StartAtLoginStatus = StartAtLoginStatus {
    supported: false,
    enabled: false,
    approval_needed: false,
    app_not_found: false,
};

#[cfg(target_os = "macos")]
mod platform {
    use super::{StartAtLoginStatus, UNSUPPORTED};
    use objc2::{
        msg_send,
        rc::autoreleasepool,
        runtime::{AnyClass, AnyObject},
    };
    use std::ffi::{c_char, CStr};

    #[link(name = "ServiceManagement", kind = "framework")]
    unsafe extern "C" {}

    const ENABLED: isize = 1;
    const REQUIRES_APPROVAL: isize = 2;
    const NOT_FOUND: isize = 3;

    fn bundled_app_executable() -> Option<std::path::PathBuf> {
        let executable = std::env::current_exe().ok()?;
        let contents = executable.parent()?.parent()?;
        let bundle = contents.parent()?;
        (contents.file_name()?.to_str()? == "Contents"
            && bundle.extension()?.to_str()?.eq_ignore_ascii_case("app"))
        .then_some(executable)
    }

    fn service_class() -> Option<&'static AnyClass> {
        AnyClass::get(c"SMAppService")
    }

    fn service(class: &'static AnyClass) -> Result<*mut AnyObject, String> {
        let service: *mut AnyObject = unsafe { msg_send![class, mainAppService] };
        if service.is_null() {
            Err("macOS did not provide SAMIX's login item service.".into())
        } else {
            Ok(service)
        }
    }

    fn read_status(service: *mut AnyObject) -> StartAtLoginStatus {
        let status: isize = unsafe { msg_send![service, status] };
        status_from_raw(status)
    }

    pub(super) fn status_from_raw(status: isize) -> StartAtLoginStatus {
        StartAtLoginStatus {
            supported: true,
            enabled: status == ENABLED,
            approval_needed: status == REQUIRES_APPROVAL,
            app_not_found: status == NOT_FOUND,
        }
    }

    fn error_message(error: *mut AnyObject) -> Option<String> {
        if error.is_null() {
            return None;
        }
        let description: *mut AnyObject = unsafe { msg_send![error, localizedDescription] };
        if description.is_null() {
            return None;
        }
        let text: *const c_char = unsafe { msg_send![description, UTF8String] };
        if text.is_null() {
            return None;
        }
        Some(
            unsafe { CStr::from_ptr(text) }
                .to_string_lossy()
                .into_owned(),
        )
    }

    pub fn status() -> Result<StartAtLoginStatus, String> {
        if bundled_app_executable().is_none() {
            return Ok(UNSUPPORTED);
        }
        autoreleasepool(|_| {
            let Some(class) = service_class() else {
                return Ok(UNSUPPORTED);
            };
            Ok(read_status(service(class)?))
        })
    }

    pub fn set_enabled(enabled: bool) -> Result<StartAtLoginStatus, String> {
        if bundled_app_executable().is_none() {
            return Err(
                "Start at login is available only from the packaged SAMIX Agent app.".to_owned(),
            );
        }

        autoreleasepool(|_| {
            let class = service_class()
                .ok_or_else(|| "Start at login requires macOS 13 or newer.".to_owned())?;
            let service = service(class)?;
            let current = read_status(service);

            if enabled {
                if current.app_not_found {
                    return Err(
                        "macOS could not identify SAMIX as a packaged, signed app. Reinstall SAMIX in Applications and try again."
                            .into(),
                    );
                }
                if current.enabled || current.approval_needed {
                    return Ok(current);
                }

                let mut error: *mut AnyObject = std::ptr::null_mut();
                let registered: bool =
                    unsafe { msg_send![service, registerAndReturnError: &mut error] };
                let updated = read_status(service);
                if registered || updated.enabled || updated.approval_needed {
                    return Ok(updated);
                }
                return Err(error_message(error)
                    .unwrap_or_else(|| "macOS could not register SAMIX as a login item.".into()));
            }

            if current.enabled || current.approval_needed {
                let mut error: *mut AnyObject = std::ptr::null_mut();
                let unregistered: bool =
                    unsafe { msg_send![service, unregisterAndReturnError: &mut error] };
                let updated = read_status(service);
                if unregistered || !updated.enabled && !updated.approval_needed {
                    return Ok(updated);
                }
                return Err(error_message(error)
                    .unwrap_or_else(|| "macOS could not remove SAMIX from Login Items.".into()));
            }

            Ok(current)
        })
    }

    pub fn open_login_items_settings() -> Result<(), String> {
        if bundled_app_executable().is_none() {
            return Err("Open Login Items from the packaged SAMIX Agent app.".into());
        }
        autoreleasepool(|_| {
            let class = service_class()
                .ok_or_else(|| "Login Items requires macOS 13 or newer.".to_owned())?;
            let _: () = unsafe { msg_send![class, openSystemSettingsLoginItems] };
            Ok(())
        })
    }
}

#[cfg(target_os = "macos")]
pub fn status() -> Result<StartAtLoginStatus, String> {
    platform::status()
}

#[cfg(target_os = "macos")]
pub fn set_enabled(enabled: bool) -> Result<StartAtLoginStatus, String> {
    platform::set_enabled(enabled)
}

#[cfg(target_os = "macos")]
pub fn open_login_items_settings() -> Result<(), String> {
    platform::open_login_items_settings()
}

#[cfg(not(target_os = "macos"))]
pub fn status() -> Result<StartAtLoginStatus, String> {
    Ok(UNSUPPORTED)
}

#[cfg(not(target_os = "macos"))]
pub fn set_enabled(_enabled: bool) -> Result<StartAtLoginStatus, String> {
    Err("Start at login is currently supported in the packaged macOS app.".into())
}

#[cfg(not(target_os = "macos"))]
pub fn open_login_items_settings() -> Result<(), String> {
    Err("Login Items settings are available in the packaged macOS app.".into())
}

#[cfg(test)]
mod tests {
    use super::{status, StartAtLoginStatus};

    #[test]
    fn login_status_serializes_for_the_webview() {
        let value = serde_json::to_value(StartAtLoginStatus {
            supported: true,
            enabled: false,
            approval_needed: true,
            app_not_found: false,
        })
        .unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "supported": true,
                "enabled": false,
                "approvalNeeded": true,
                "appNotFound": false
            })
        );
    }

    #[test]
    fn non_packaged_process_does_not_install_a_login_item() {
        let status = status().unwrap();
        assert!(!status.supported);
        assert!(!status.enabled);
        assert!(super::set_enabled(true).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_service_status_maps_approval_and_missing_app() {
        assert_eq!(
            super::platform::status_from_raw(1),
            StartAtLoginStatus {
                supported: true,
                enabled: true,
                approval_needed: false,
                app_not_found: false,
            }
        );
        assert_eq!(
            super::platform::status_from_raw(2),
            StartAtLoginStatus {
                supported: true,
                enabled: false,
                approval_needed: true,
                app_not_found: false,
            }
        );
        assert_eq!(
            super::platform::status_from_raw(3),
            StartAtLoginStatus {
                supported: true,
                enabled: false,
                approval_needed: false,
                app_not_found: true,
            }
        );
    }
}
