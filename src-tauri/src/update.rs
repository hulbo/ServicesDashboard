//! 앱 안에서 업데이트.
//!
//! GitHub 최신 릴리스의 `latest.json`을 읽어 새 버전이 있는지 보고, 설치본을 받아 서명(앱에 넣은 공개 키)을
//! 검증한 뒤 설치한다. Windows 설치 프로그램의 제약으로 설치를 시작하면 앱이 바로 끝나고, 설치가 끝나면
//! 설치 프로그램이 앱을 다시 켠다. 그래서 설치 전에 실행 중인 서비스를 먼저 멈춘다.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::commands::{AppCore, stop_everything};

/// 시험용: 이 환경변수가 있으면 설정의 주소 대신 여기서 latest.json을 읽는다. 서명 검증은 그대로 한다.
pub const ENDPOINT_ENV: &str = "SERVICES_DASHBOARD_UPDATE_URL";
/// 받는 중 진행률 이벤트
pub const EVENT_PROGRESS: &str = "update://progress";
/// 바탕화면의 '업데이트' 바로가기가 앱을 이 인자로 실행한다 (설치 후크 windows/hooks.nsh).
/// 앱은 새 버전을 확인하고, 있으면 설치할지 묻는다.
pub const UPDATE_ARG: &str = "--update";
/// 이미 떠 있는 앱에 '업데이트' 바로가기 요청이 왔음을 알리는 이벤트
pub const EVENT_REQUESTED: &str = "update://requested";

const CHECK_TIMEOUT: Duration = Duration::from_secs(20);

/// 확인한 업데이트와 받아 둔 설치본, '업데이트' 바로가기 요청
#[derive(Default)]
pub struct UpdateState {
    pending: Mutex<Option<Update>>,
    bytes: Mutex<Option<Vec<u8>>>,
    requested: AtomicBool,
}

impl UpdateState {
    /// 실행 인자에 `--update`가 있으면 요청을 걸어 둔다 (화면이 뜨면 가져간다)
    pub fn from_args<I: IntoIterator<Item = S>, S: AsRef<str>>(args: I) -> Self {
        let state = Self::default();
        if has_update_arg(args) {
            state.requested.store(true, Ordering::SeqCst);
        }
        state
    }
}

pub fn has_update_arg<I: IntoIterator<Item = S>, S: AsRef<str>>(args: I) -> bool {
    args.into_iter().any(|a| a.as_ref() == UPDATE_ARG)
}

/// 이미 떠 있는 앱을 다시 실행했을 때(단일 인스턴스): `--update`면 요청을 걸고 화면에 알린다.
/// 화면은 이벤트를 받거나 시작할 때 [`update_take_request`]로 요청을 한 번만 가져간다.
pub fn on_second_instance<R: Runtime>(app: &AppHandle<R>, args: &[String]) {
    if !has_update_arg(args) {
        return;
    }
    if let Some(state) = app.try_state::<UpdateState>() {
        state.requested.store(true, Ordering::SeqCst);
    }
    let _ = app.emit(EVENT_REQUESTED, ());
}

/// '업데이트' 바로가기 요청이 있었으면 true를 돌려주고 지운다
#[tauri::command]
pub fn update_take_request(state: State<'_, UpdateState>) -> bool {
    state.requested.swap(false, Ordering::SeqCst)
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub current_version: String,
    /// 릴리스 노트 (latest.json의 notes)
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Progress {
    pub downloaded: u64,
    pub total: Option<u64>,
}

/// 새 버전이 있으면 그 정보를, 이미 최신이면 None
#[tauri::command]
pub async fn update_check(app: AppHandle, state: State<'_, UpdateState>) -> Result<Option<UpdateInfo>, String> {
    let mut builder = app.updater_builder().timeout(CHECK_TIMEOUT);
    if let Ok(url) = std::env::var(ENDPOINT_ENV) {
        let url = url.parse().map_err(|e| format!("업데이트 주소가 잘못됐습니다: {e}"))?;
        builder = builder.endpoints(vec![url]).map_err(|e| e.to_string())?;
    }
    let updater = builder.build().map_err(|e| e.to_string())?;
    let update = updater.check().await.map_err(|e| format!("업데이트를 확인하지 못했습니다: {e}"))?;
    let info = update.as_ref().map(|u| UpdateInfo {
        version: u.version.clone(),
        current_version: u.current_version.clone(),
        notes: u.body.clone().filter(|b| !b.trim().is_empty()),
    });
    *state.pending.lock().unwrap() = update;
    *state.bytes.lock().unwrap() = None;
    Ok(info)
}

/// 설치본을 받고 서명을 검증한다. 진행률은 `update://progress` 이벤트로 보낸다.
#[tauri::command]
pub async fn update_download(app: AppHandle, state: State<'_, UpdateState>) -> Result<(), String> {
    let update = state.pending.lock().unwrap().clone().ok_or("확인된 업데이트가 없습니다")?;
    let mut downloaded = 0u64;
    let mut last = Instant::now() - Duration::from_secs(1);
    let bytes = update
        .download(
            |chunk, total| {
                downloaded += chunk as u64;
                if last.elapsed() >= Duration::from_millis(100) || Some(downloaded) == total {
                    last = Instant::now();
                    let _ = app.emit(EVENT_PROGRESS, Progress { downloaded, total });
                }
            },
            || {},
        )
        .await
        .map_err(|e| format!("업데이트를 받지 못했습니다: {e}"))?;
    *state.bytes.lock().unwrap() = Some(bytes);
    Ok(())
}

/// 실행 중인 서비스를 멈추고 설치를 시작한다. 성공하면 앱이 끝나고, 설치가 끝나면 다시 켜진다.
#[tauri::command]
pub async fn update_install(core: State<'_, Arc<AppCore>>, state: State<'_, UpdateState>) -> Result<(), String> {
    let update = state.pending.lock().unwrap().clone().ok_or("확인된 업데이트가 없습니다")?;
    let bytes = state.bytes.lock().unwrap().take().ok_or("업데이트를 먼저 받아야 합니다")?;
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _ = stop_everything(&core);
        core.files.flush();
        update.install(bytes).map_err(|e| format!("업데이트를 설치하지 못했습니다: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 업데이트 설정이 실제 릴리스를 가리키는지 (https, 최신 릴리스의 latest.json, 공개 키)
    #[test]
    fn updater_config_points_to_latest_release() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let updater = &conf["plugins"]["updater"];
        let endpoints = updater["endpoints"].as_array().unwrap();
        assert_eq!(endpoints.len(), 1);
        assert_eq!(
            endpoints[0].as_str().unwrap(),
            "https://github.com/hulbo/ServicesDashboard/releases/latest/download/latest.json"
        );
        assert!(updater["pubkey"].as_str().unwrap().len() > 100);
        assert_eq!(updater["windows"]["installMode"], "passive");
        // 서명에 적힌 버전과 latest.json의 버전이 같아야 하고, 버전이 없는 서명은 받지 않는다
        assert_eq!(updater["requireSignedVersion"], true);
        assert_eq!(updater.get("dangerousInsecureTransportProtocol"), None);
        assert_eq!(conf["bundle"]["createUpdaterArtifacts"], true);
    }

    #[test]
    fn update_arg_is_taken_once() {
        assert!(has_update_arg(["services-dashboard.exe", "--update"]));
        assert!(!has_update_arg(["services-dashboard.exe"]));
        assert!(!has_update_arg(["services-dashboard.exe", "--updated"]));
        let state = UpdateState::from_args(["services-dashboard.exe", UPDATE_ARG]);
        assert!(state.requested.swap(false, Ordering::SeqCst));
        assert!(!state.requested.load(Ordering::SeqCst));
        assert!(!UpdateState::from_args(["services-dashboard.exe"]).requested.load(Ordering::SeqCst));
    }

    /// 설치 후크가 만드는 '업데이트' 바로가기가 앱이 알아듣는 인자로 실행하는지
    #[test]
    fn installer_hook_creates_shortcuts() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["bundle"]["windows"]["nsis"]["installerHooks"], "./windows/hooks.nsh");
        let hooks = include_str!("../windows/hooks.nsh");
        assert!(hooks.contains("NSIS_HOOK_POSTINSTALL") && hooks.contains("NSIS_HOOK_POSTUNINSTALL"));
        assert!(hooks.contains(&format!("\"{UPDATE_ARG}\"")), "업데이트 바로가기 인자가 {UPDATE_ARG}가 아님");
    }

    #[test]
    fn update_info_is_camel_case() {
        let info = UpdateInfo { version: "0.2.0".into(), current_version: "0.1.11".into(), notes: None };
        let v = serde_json::to_value(info).unwrap();
        assert_eq!(v["currentVersion"], "0.1.11");
    }
}
