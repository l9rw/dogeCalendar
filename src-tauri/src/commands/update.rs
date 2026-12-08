use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    future::Future,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_updater::UpdaterExt;
use tokio::sync::Notify;

use crate::state::AppState;

const RELEASES_API: &str = "https://api.github.com/repos/l9rw/dogeCalendar/releases";
const RELEASES_LATEST_API: &str = "https://api.github.com/repos/l9rw/dogeCalendar/releases/latest";
const RELEASES_URL: &str = "https://github.com/l9rw/dogeCalendar/releases/tag/";
const MAX_PACKAGE_SIZE: u64 = 300_000_000;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const METADATA_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);
const CANCELLED: &str = "cancelled: update download cancelled";
const DOWNLOADING: u8 = 0;
const CANCEL_REQUESTED: u8 = 1;
const INSTALLING: u8 = 2;

#[derive(Default)]
pub struct UpdateRuntime {
    active: Mutex<Option<Arc<UpdateOperation>>>,
}

#[derive(Default)]
struct UpdateOperation {
    phase: AtomicU8,
    cancelled: Notify,
}

struct UpdateGuard<'a> {
    runtime: &'a UpdateRuntime,
    operation: Arc<UpdateOperation>,
}

impl UpdateRuntime {
    fn begin(&self) -> Result<UpdateGuard<'_>, String> {
        let mut active = self.active.lock().map_err(|error| error.to_string())?;
        if active.is_some() {
            return Err("update already in progress".into());
        }
        let operation = Arc::new(UpdateOperation::default());
        *active = Some(operation.clone());
        Ok(UpdateGuard {
            runtime: self,
            operation,
        })
    }

    fn cancel(&self) -> Result<(), String> {
        let active = self.active.lock().map_err(|error| error.to_string())?;
        if let Some(operation) = active.as_ref() {
            match operation.phase.compare_exchange(
                DOWNLOADING,
                CANCEL_REQUESTED,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) | Err(CANCEL_REQUESTED) => operation.cancelled.notify_one(),
                Err(_) => return Err("installation in progress; cancellation unavailable".into()),
            }
        }
        Ok(())
    }
}

impl Drop for UpdateGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.runtime.active.lock() {
            *active = None;
        }
    }
}

impl UpdateOperation {
    async fn run<T>(&self, work: impl Future<Output = Result<T, String>>) -> Result<T, String> {
        let cancelled = async {
            loop {
                if self.phase.load(Ordering::SeqCst) == CANCEL_REQUESTED {
                    break;
                }
                // notify_one retains a permit if cancellation races with this await.
                self.cancelled.notified().await;
            }
        };
        tokio::select! {
            biased;
            _ = cancelled => Err(CANCELLED.into()),
            result = work => result,
        }
    }

    fn begin_install(&self) -> Result<(), String> {
        self.phase
            .compare_exchange(DOWNLOADING, INSTALLING, Ordering::SeqCst, Ordering::SeqCst)
            .map(|_| ())
            .map_err(|_| CANCELLED.into())
    }
}

#[tauri::command]
pub fn cancel_update(state: State<'_, UpdateRuntime>) -> Result<(), String> {
    state.cancel()
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress {
    version: String,
    phase: &'static str,
    downloaded: u64,
    total: Option<u64>,
}

struct ProgressReporter<'a> {
    app: &'a AppHandle,
    payload: UpdateProgress,
    last_emit: Instant,
}

impl<'a> ProgressReporter<'a> {
    fn new(app: &'a AppHandle, version: String) -> Self {
        let reporter = Self {
            app,
            payload: UpdateProgress {
                version,
                phase: "checking",
                downloaded: 0,
                total: None,
            },
            last_emit: Instant::now(),
        };
        reporter.emit();
        reporter
    }

    fn emit(&self) {
        let _ = self.app.emit_to("main", "update-progress", &self.payload);
    }

    fn phase(&mut self, phase: &'static str, total: Option<u64>) {
        self.payload.phase = phase;
        self.payload.total = total;
        self.last_emit = Instant::now();
        self.emit();
    }

    fn chunk(&mut self, length: usize, total: Option<u64>) -> Result<(), String> {
        if total.is_some_and(|size| size == 0 || size > MAX_PACKAGE_SIZE) {
            return Err("安装包大小异常".into());
        }
        self.payload.downloaded = checked_download_size(
            self.payload.downloaded,
            length,
            total.unwrap_or(MAX_PACKAGE_SIZE),
        )?;
        self.payload.total = total;
        if self.last_emit.elapsed() >= Duration::from_millis(100) {
            self.last_emit = Instant::now();
            self.emit();
        }
        Ok(())
    }
}

fn update_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("dogeCalendar-updater")
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(DOWNLOAD_TIMEOUT)
        .build()
        .map_err(|error| format!("创建更新客户端失败：{error}"))
}

fn normalize_version(value: &str) -> Result<semver::Version, semver::Error> {
    let value = value.strip_prefix('v').unwrap_or(value);
    let suffix = value.find(['-', '+']).unwrap_or(value.len());
    if value[..suffix].matches('.').count() == 1 {
        semver::Version::parse(&format!("{}.0{}", &value[..suffix], &value[suffix..]))
    } else {
        semver::Version::parse(value)
    }
}

#[derive(Deserialize)]
struct GithubRelease {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<GithubAsset>,
}

#[derive(Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
    digest: Option<String>,
    size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    current_version: String,
    has_release: bool,
    release: Option<AvailableRelease>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableRelease {
    version: String,
    url: String,
}

fn available_release(
    release: &GithubRelease,
    current: &str,
    include_beta: bool,
) -> Option<AvailableRelease> {
    let latest = normalize_version(&release.tag_name).ok()?;
    if release.draft || (!include_beta && (release.prerelease || !latest.pre.is_empty())) {
        return None;
    }
    let installed = normalize_version(current).ok()?;
    if latest <= installed {
        return None;
    }
    Some(AvailableRelease {
        version: latest.to_string(),
        url: format!("{RELEASES_URL}{}", release.tag_name),
    })
}

async fn fetch_releases(
    client: &reqwest::Client,
    include_beta: bool,
) -> Result<Vec<GithubRelease>, String> {
    let request = if include_beta {
        client.get(RELEASES_API)
    } else {
        client.get(RELEASES_LATEST_API)
    };
    let response = request
        .timeout(METADATA_TIMEOUT)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|error| format!("无法连接 GitHub：{error}"))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(Vec::new());
    }
    let response = response
        .error_for_status()
        .map_err(|error| format!("获取发布版本失败：{error}"))?;
    if include_beta {
        response
            .json::<Vec<GithubRelease>>()
            .await
            .map_err(|error| format!("解析发布版本失败：{error}"))
    } else {
        response
            .json::<GithubRelease>()
            .await
            .map(|release| vec![release])
            .map_err(|error| format!("解析发布版本失败：{error}"))
    }
}

#[tauri::command]
pub async fn check_for_updates(
    app: AppHandle,
    state: State<'_, AppState>,
    include_beta: Option<bool>,
) -> Result<UpdateCheck, String> {
    // Respect runtime network governance so the online-update flow cannot
    // bypass a disabled network flag.
    if !state.network_enabled() {
        return Err("网络已关闭，无法检查更新".into());
    }
    let current_version = app.package_info().version.to_string();
    let client = update_client()?;
    let releases = fetch_releases(&client, include_beta.unwrap_or(false)).await?;
    if releases.is_empty() {
        return Ok(UpdateCheck {
            current_version,
            has_release: false,
            release: None,
        });
    }
    let candidate = releases
        .iter()
        .filter_map(|release| {
            available_release(release, &current_version, include_beta.unwrap_or(false))
        })
        .max_by(|a, b| {
            semver::Version::parse(&a.version)
                .ok()
                .cmp(&semver::Version::parse(&b.version).ok())
        });
    Ok(UpdateCheck {
        release: candidate,
        current_version,
        has_release: true,
    })
}

fn asset_for_platform(release: &GithubRelease) -> Option<&GithubAsset> {
    let version = normalize_version(&release.tag_name).ok()?;
    #[cfg(all(windows, target_arch = "x86_64"))]
    let name = format!("dogeCalendar_{version}_x64-setup.exe");
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    let name = format!("dogeCalendar_{version}_aarch64.dmg");
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    let name = format!("dogeCalendar_{version}_x64.dmg");
    #[cfg(not(any(
        all(windows, target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64")
    )))]
    return None;
    #[cfg(any(
        all(windows, target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64")
    ))]
    release.assets.iter().find(|asset| asset.name == name)
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, AppState>,
    runtime: State<'_, UpdateRuntime>,
    version: String,
    include_beta: bool,
) -> Result<(), String> {
    let guard = runtime.begin()?;
    let operation = &guard.operation;
    if !state.network_enabled() {
        return Err("网络已关闭，无法下载更新".into());
    }
    let version = normalize_version(&version)
        .map_err(|_| "更新版本无效")?
        .to_string();
    let mut progress = ProgressReporter::new(&app, version.clone());
    let client = update_client()?;
    let current = app.package_info().version.to_string();
    let release = operation
        .run(fetch_releases(&client, include_beta))
        .await?
        .into_iter()
        .find(|release| {
            available_release(release, &current, include_beta)
                .is_some_and(|candidate| candidate.version == version)
        })
        .ok_or("发布版本已失效，请重新检查更新")?;
    let endpoint = format!(
        "https://github.com/l9rw/dogeCalendar/releases/download/{}/latest.json",
        release.tag_name
    );
    let url = reqwest::Url::parse(&endpoint).map_err(|error| error.to_string())?;
    // The plugin collapses all non-2xx responses into ReleaseNotFound. Probe explicitly:
    // only an HTTP 404 permits compatibility with releases predating signed manifests.
    let legacy = operation
        .run(async {
            let response = client
                .get(url.clone())
                .timeout(METADATA_TIMEOUT)
                .send()
                .await
                .map_err(|error| format!("获取更新签名信息失败：{error}"))?;
            legacy_manifest(response.status(), &release)
        })
        .await?;

    if !legacy {
        let updater = app
            .updater_builder()
            .timeout(METADATA_TIMEOUT)
            .configure_client(|client| client.connect_timeout(CONNECT_TIMEOUT))
            .endpoints(vec![url])
            .and_then(|builder| builder.build())
            .map_err(|error| format!("初始化签名更新失败：{error}"))?;
        let mut update = operation
            .run(async {
                updater
                    .check()
                    .await
                    .map_err(|error| format!("检查签名更新失败：{error}"))?
                    .ok_or_else(|| "签名更新信息缺失".to_string())
            })
            .await?;
        if normalize_version(&update.version)
            .ok()
            .map(|value| value.to_string())
            != Some(version.clone())
        {
            return Err("签名更新版本与所选版本不一致".into());
        }
        let asset = release
            .assets
            .iter()
            .find(|asset| asset.browser_download_url == update.download_url.as_str())
            .ok_or("签名更新包不属于所选发布版本")?;
        validate_asset_url(&update.download_url, &release, asset)?;
        validate_package_size(asset.size)?;
        #[cfg(windows)]
        if asset_for_platform(&release).is_none_or(|expected| expected.name != asset.name) {
            return Err("签名更新包不是当前平台的 EXE 安装程序".into());
        }
        #[cfg(target_os = "macos")]
        if !asset.name.ends_with(".app.tar.gz") {
            return Err("签名更新包不是 macOS 应用归档".into());
        }
        // check() does not propagate its timeout into Update in updater 2.12.
        update.timeout = Some(DOWNLOAD_TIMEOUT);
        progress.phase("downloading", Some(asset.size));
        let size_error = Mutex::new(None);
        let too_large = Notify::new();
        let download = async {
            update
                .download(
                    |length, total| {
                        let result = progress.chunk(length, total.or(Some(asset.size)));
                        if let Err(error) = result {
                            *size_error.lock().expect("update size mutex poisoned") = Some(error);
                            too_large.notify_one();
                        }
                    },
                    || {},
                )
                .await
                .map_err(|error| format!("下载或验证签名更新失败：{error}"))
        };
        let bytes = operation
            .run(async {
                tokio::select! {
                    biased;
                    _ = too_large.notified() => Err("安装包过大".into()),
                    result = download => result,
                }
            })
            .await?;
        if let Some(error) = size_error.into_inner().map_err(|error| error.to_string())? {
            return Err(error);
        }
        if bytes.len() as u64 != asset.size {
            return Err("签名安装包大小与发布信息不一致".into());
        }
        #[cfg(windows)]
        {
            let mut directory = UpdateDirectory::create()?;
            let package = directory.path.join(&asset.name);
            fs::write(&package, &bytes).map_err(|error| format!("保存安装包失败：{error}"))?;
            operation.begin_install()?;
            progress.phase("installing", Some(asset.size));
            launch_update(&app, &package, &directory.path)?;
            directory.handed_off = true;
            app.exit(0);
            return Ok(());
        }
        #[cfg(not(windows))]
        {
            // macOS install mutates the application bundle synchronously. Never race it
            // with cancellation; only the preceding download is cancellable.
            operation.begin_install()?;
            progress.phase("installing", Some(asset.size));
            update
                .install(bytes)
                .map_err(|error| format!("安装签名更新失败：{error}"))?;
            app.restart();
        }
    }

    let asset = asset_for_platform(&release).ok_or("此版本没有适用于当前系统的安装包")?;
    let mut directory = UpdateDirectory::create()?;
    let package = directory.path.join(&asset.name);
    operation
        .run(download_legacy(
            &client,
            &release,
            asset,
            &package,
            &mut progress,
        ))
        .await?;
    operation.begin_install()?;
    progress.phase("installing", Some(asset.size));
    launch_update(&app, &package, &directory.path)?;
    directory.handed_off = true;
    app.exit(0);
    Ok(())
}

fn legacy_manifest(status: reqwest::StatusCode, release: &GithubRelease) -> Result<bool, String> {
    if status == reqwest::StatusCode::NOT_FOUND {
        let version = normalize_version(&release.tag_name).map_err(|error| error.to_string())?;
        // v0.1.3 is the first published tag containing signed updater support
        // (2ec5edb). A removed manifest must never downgrade a signed-era release.
        if (version.major, version.minor, version.patch) < (0, 1, 3)
            && !release
                .assets
                .iter()
                .any(|asset| asset.name.ends_with(".sig"))
        {
            Ok(true)
        } else {
            Err("此发布版本必须提供签名更新信息，不能回退到未签名安装".into())
        }
    } else if status == reqwest::StatusCode::OK {
        Ok(false)
    } else {
        Err(format!("获取更新签名信息失败：HTTP {status}"))
    }
}

fn validate_package_size(size: u64) -> Result<(), String> {
    if size == 0 || size > MAX_PACKAGE_SIZE {
        return Err("安装包大小异常".into());
    }
    Ok(())
}

fn checked_download_size(downloaded: u64, chunk: usize, expected: u64) -> Result<u64, String> {
    downloaded
        .checked_add(chunk as u64)
        .filter(|size| *size <= expected && *size <= MAX_PACKAGE_SIZE)
        .ok_or_else(|| "安装包大小超出限制".into())
}

fn validate_asset_url(
    url: &reqwest::Url,
    release: &GithubRelease,
    asset: &GithubAsset,
) -> Result<(), String> {
    let expected_path = format!(
        "/l9rw/dogeCalendar/releases/download/{}/{}",
        release.tag_name, asset.name
    );
    if url.scheme() != "https"
        || url.host_str() != Some("github.com")
        || url.path() != expected_path
        || url.query().is_some()
        || url.fragment().is_some()
        || asset.name.contains(['/', '\\'])
        || asset.name == "."
        || asset.name == ".."
    {
        return Err("安装包下载地址不可信".into());
    }
    Ok(())
}

async fn download_legacy(
    client: &reqwest::Client,
    release: &GithubRelease,
    asset: &GithubAsset,
    package: &Path,
    progress: &mut ProgressReporter<'_>,
) -> Result<(), String> {
    let digest = asset
        .digest
        .as_deref()
        .and_then(|value| value.strip_prefix("sha256:"))
        .filter(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or("发布版本缺少有效的 SHA-256 校验值")?;
    validate_package_size(asset.size)?;
    let url =
        reqwest::Url::parse(&asset.browser_download_url).map_err(|error| error.to_string())?;
    validate_asset_url(&url, release, asset)?;
    progress.phase("downloading", Some(asset.size));
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|error| format!("下载安装包失败：{error}"))?
        .error_for_status()
        .map_err(|error| format!("下载安装包失败：{error}"))?;
    if response
        .content_length()
        .is_some_and(|size| size != asset.size)
    {
        return Err("安装包大小与发布信息不一致".into());
    }
    let mut file = fs::File::create(package).map_err(|error| format!("保存安装包失败：{error}"))?;
    let mut hash = Sha256::new();
    let mut downloaded = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("读取安装包失败：{error}"))?
    {
        downloaded = checked_download_size(downloaded, chunk.len(), asset.size)?;
        file.write_all(&chunk)
            .map_err(|error| format!("保存安装包失败：{error}"))?;
        hash.update(&chunk);
        progress.chunk(chunk.len(), Some(asset.size))?;
    }
    if downloaded != asset.size || format!("{:x}", hash.finalize()) != digest.to_ascii_lowercase() {
        return Err("安装包校验失败，请重新下载".into());
    }
    file.sync_all()
        .map_err(|error| format!("保存安装包失败：{error}"))?;
    Ok(())
}

struct UpdateDirectory {
    path: PathBuf,
    handed_off: bool,
}

impl UpdateDirectory {
    fn create() -> Result<Self, String> {
        let path = std::env::temp_dir().join(format!(
            "dogeCalendar-update-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|error| error.to_string())?
                .as_nanos()
        ));
        fs::create_dir(&path).map_err(|error| format!("创建更新目录失败：{error}"))?;
        Ok(Self {
            path,
            handed_off: false,
        })
    }
}

impl Drop for UpdateDirectory {
    fn drop(&mut self) {
        if !self.handed_off {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

#[cfg(windows)]
fn launch_update(_app: &AppHandle, package: &Path, directory: &Path) -> Result<(), String> {
    let current_exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let script = directory.join("install.ps1");
    fs::write(
        &script,
        r#"param($ParentPid, $Installer, $AppExe, $UpdateDir)
while (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 500 }
try {
    $process = Start-Process -FilePath $Installer -ArgumentList '/S' -Wait -PassThru
    if ($process.ExitCode -eq 0) { Start-Process -FilePath $AppExe }
} finally { Remove-Item -LiteralPath $UpdateDir -Recurse -Force -ErrorAction SilentlyContinue }
"#,
    )
    .map_err(|error| error.to_string())?;
    Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(script)
        .arg(std::process::id().to_string())
        .arg(package)
        .arg(current_exe)
        .arg(directory)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("启动更新安装程序失败：{error}"))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn launch_update(_app: &AppHandle, package: &Path, directory: &Path) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let bundle = exe
        .ancestors()
        .find(|path| path.extension().is_some_and(|ext| ext == "app"))
        .ok_or("请从已安装的 .app 中运行更新")?;
    let parent = bundle.parent().ok_or("无法定位应用安装目录")?;
    let staged = parent.join(format!(".dogeCalendar-update-{}.app", std::process::id()));
    let backup = parent.join(format!(".dogeCalendar-backup-{}.app", std::process::id()));
    if staged.exists() || backup.exists() {
        return Err("上次更新尚未清理，请重新启动后再试".into());
    }
    let probe = parent.join(format!(".dogeCalendar-write-test-{}", std::process::id()));
    fs::write(&probe, b"").map_err(|_| "应用安装目录不可写，请将应用移到可写目录后更新")?;
    fs::remove_file(probe).map_err(|error| error.to_string())?;
    let mount = directory.join("mount");
    fs::create_dir(&mount).map_err(|error| error.to_string())?;
    let attached = Command::new("hdiutil")
        .args(["attach", "-readonly", "-nobrowse", "-quiet", "-mountpoint"])
        .arg(&mount)
        .arg(package)
        .output()
        .map_err(|error| error.to_string())?;
    if !attached.status.success() {
        return Err(format!(
            "挂载安装包失败：{}",
            String::from_utf8_lossy(&attached.stderr)
        ));
    }
    let source = mount.join(bundle.file_name().ok_or("无法定位应用名称")?);
    let copy = if source.is_dir() {
        Command::new("ditto")
            .arg(&source)
            .arg(&staged)
            .status()
            .map_err(|error| error.to_string())?
    } else {
        let _ = Command::new("hdiutil").arg("detach").arg(&mount).status();
        return Err("安装包中没有对应的应用程序".into());
    };
    let detached = Command::new("hdiutil")
        .arg("detach")
        .arg(&mount)
        .status()
        .map_err(|error| error.to_string())?;
    if !copy.success() || !detached.success() {
        let _ = fs::remove_dir_all(&staged);
        return Err("无法准备更新应用程序".into());
    }
    let script = r#"while kill -0 "$1" 2>/dev/null; do sleep 1; done
if mv "$2" "$4"; then
  if mv "$3" "$2"; then
    open "$2"
    rm -rf "$4" "$5"
  else
    mv "$4" "$2"
    rm -rf "$3" "$5"
  fi
fi"#;
    let result = Command::new("/bin/sh")
        .args(["-c", script, "update-helper"])
        .arg(std::process::id().to_string())
        .arg(bundle)
        .arg(&staged)
        .arg(&backup)
        .arg(directory)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    if let Err(error) = result {
        let _ = fs::remove_dir_all(&staged);
        return Err(format!("启动更新程序失败：{error}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str) -> GithubRelease {
        GithubRelease {
            tag_name: tag.into(),
            draft: false,
            prerelease: false,
            assets: Vec::new(),
        }
    }

    #[test]
    fn compares_semantic_versions() {
        assert_eq!(
            available_release(&release("v0.10.0"), "0.9.9", false)
                .unwrap()
                .version,
            "0.10.0"
        );
        assert_eq!(
            available_release(&release("v0.10"), "0.9.9", false)
                .unwrap()
                .url,
            "https://github.com/l9rw/dogeCalendar/releases/tag/v0.10"
        );
        assert!(available_release(&release("v0.9.9"), "0.9.9", false).is_none());
        assert!(available_release(&release("v0.9.8"), "0.9.9", false).is_none());
        assert!(available_release(&release("unexpected/tag"), "0.9.9", false).is_none());
        assert_eq!(normalize_version("v0.2").unwrap().to_string(), "0.2.0");
        assert_eq!(
            normalize_version("v0.2-beta.1").unwrap().to_string(),
            "0.2.0-beta.1"
        );
        assert!(available_release(&release("v0.2.0"), "v0.2", false).is_none());
    }

    #[test]
    fn stable_channel_rejects_both_prerelease_signals() {
        // Drafts are always rejected regardless of beta mode.
        let mut candidate = release("v1.0.0");
        candidate.draft = true;
        assert!(available_release(&candidate, "0.9.9", false).is_none());
        assert!(available_release(&candidate, "0.9.9", true).is_none());

        let mut prerelease = release("v1.0.0");
        prerelease.prerelease = true;
        assert!(available_release(&prerelease, "0.9.9", false).is_none());
        assert!(available_release(&prerelease, "0.9.9", true).is_some());
        let unmarked = release("v1.0.0-beta.1");
        assert!(available_release(&unmarked, "0.9.9", false).is_none());
        assert!(available_release(&unmarked, "0.9.9", true).is_some());
    }

    #[test]
    fn only_explicit_manifest_404_allows_legacy() {
        use reqwest::StatusCode;
        let legacy = release("v0.1.2");
        assert_eq!(legacy_manifest(StatusCode::NOT_FOUND, &legacy), Ok(true));
        assert_eq!(legacy_manifest(StatusCode::OK, &legacy), Ok(false));
        for status in [
            StatusCode::NO_CONTENT,
            StatusCode::FORBIDDEN,
            StatusCode::TOO_MANY_REQUESTS,
            StatusCode::INTERNAL_SERVER_ERROR,
        ] {
            assert!(legacy_manifest(status, &legacy).is_err());
        }
        // Plugin errors have no fallback conversion: missing target, malformed JSON,
        // signature and request failures all propagate from the signed branch.
    }

    #[test]
    fn missing_manifest_never_downgrades_signed_era_releases() {
        for tag in ["v0.1.3", "v0.1.3-beta.1", "v0.2", "v1.0.0", "invalid"] {
            assert!(legacy_manifest(reqwest::StatusCode::NOT_FOUND, &release(tag)).is_err());
        }
        let mut signed = release("v0.1.2");
        signed.assets.push(GithubAsset {
            name: "installer.exe.sig".into(),
            browser_download_url: String::new(),
            digest: None,
            size: 1,
        });
        assert!(legacy_manifest(reqwest::StatusCode::NOT_FOUND, &signed).is_err());
        assert_eq!(legacy_manifest(reqwest::StatusCode::OK, &signed), Ok(false));
    }

    #[test]
    fn streamed_size_is_bounded_even_without_content_length() {
        assert_eq!(checked_download_size(0, 10, 10), Ok(10));
        assert!(checked_download_size(9, 2, 10).is_err());
        assert!(checked_download_size(MAX_PACKAGE_SIZE, 1, u64::MAX).is_err());
        assert!(checked_download_size(u64::MAX, 1, u64::MAX).is_err());
        assert!(validate_package_size(0).is_err());
        assert!(validate_package_size(MAX_PACKAGE_SIZE + 1).is_err());
        assert!(validate_package_size(MAX_PACKAGE_SIZE).is_ok());
    }

    #[test]
    fn busy_guard_and_install_boundary_are_exclusive() {
        let runtime = UpdateRuntime::default();
        let guard = runtime.begin().unwrap();
        assert!(runtime.begin().err().unwrap().contains("in progress"));
        guard.operation.begin_install().unwrap();
        assert!(runtime.cancel().unwrap_err().contains("in progress"));
        assert_eq!(guard.operation.phase.load(Ordering::SeqCst), INSTALLING);
        drop(guard);
        assert!(runtime.begin().is_ok());
    }

    #[tokio::test]
    async fn cancellation_interrupts_pending_work_and_resets_for_next_attempt() {
        let runtime = UpdateRuntime::default();
        let guard = runtime.begin().unwrap();
        let work = async {
            runtime.cancel().unwrap();
            std::future::pending::<Result<(), String>>().await
        };
        let result = tokio::time::timeout(Duration::from_secs(1), guard.operation.run(work))
            .await
            .expect("cancellation should wake the pending operation");
        assert!(result.unwrap_err().starts_with("cancelled:"));
        assert!(guard
            .operation
            .begin_install()
            .unwrap_err()
            .starts_with("cancelled:"));
        drop(guard);
        let next = runtime.begin().unwrap();
        assert!(next.operation.run(async { Ok(()) }).await.is_ok());
    }

    #[tokio::test]
    async fn cancellation_before_await_does_not_poll_work() {
        let runtime = UpdateRuntime::default();
        let guard = runtime.begin().unwrap();
        runtime.cancel().unwrap();
        runtime.cancel().unwrap();
        let result = guard
            .operation
            .run(async {
                panic!("cancelled request must not be polled");
                #[allow(unreachable_code)]
                Ok(())
            })
            .await;
        assert!(result.unwrap_err().starts_with("cancelled:"));
    }

    #[tokio::test]
    async fn cancelling_partial_download_drops_file_before_directory_cleanup() {
        let runtime = UpdateRuntime::default();
        let guard = runtime.begin().unwrap();
        let directory = UpdateDirectory::create().unwrap();
        let path = directory.path.clone();
        let result = guard
            .operation
            .run(async {
                let mut partial = fs::File::create(path.join("partial.exe")).unwrap();
                partial.write_all(b"partial bytes").unwrap();
                runtime.cancel().unwrap();
                std::future::pending::<Result<(), String>>().await
            })
            .await;
        assert!(result.unwrap_err().starts_with("cancelled:"));
        drop(directory);
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn operation_errors_remain_errors_and_release_busy_guard() {
        let runtime = UpdateRuntime::default();
        for error in ["invalid signature", "invalid JSON", "network timeout"] {
            let guard = runtime.begin().unwrap();
            let result = guard
                .operation
                .run(async { Err::<(), _>(error.into()) })
                .await;
            assert_eq!(result, Err(error.to_string()));
            drop(guard);
        }
        assert!(runtime.begin().is_ok());
    }

    #[test]
    fn temporary_directory_is_removed_unless_handed_off() {
        let directory = UpdateDirectory::create().unwrap();
        let path = directory.path.clone();
        fs::write(path.join("partial.exe"), b"incomplete").unwrap();
        drop(directory);
        assert!(!path.exists());
    }

    #[test]
    fn asset_url_is_scoped_to_exact_release_and_filename() {
        let candidate = release("v1.2.3");
        let asset = GithubAsset {
            name: "dogeCalendar_1.2.3_x64-setup.exe".into(),
            browser_download_url: String::new(),
            digest: None,
            size: 10,
        };
        let valid = format!(
            "https://github.com/l9rw/dogeCalendar/releases/download/v1.2.3/{}",
            asset.name
        );
        assert!(
            validate_asset_url(&reqwest::Url::parse(&valid).unwrap(), &candidate, &asset).is_ok()
        );
        for invalid in [
            valid.replace("github.com", "example.com"),
            valid.replace("v1.2.3/", "v1.2.4/"),
            format!("{valid}?other=1"),
        ] {
            assert!(validate_asset_url(
                &reqwest::Url::parse(&invalid).unwrap(),
                &candidate,
                &asset
            )
            .is_err());
        }
    }

    #[test]
    fn matches_only_current_architecture_installer() {
        let mut candidate = release("v1.2");
        candidate.assets = vec![
            GithubAsset {
                name: "unrelated.exe".into(),
                browser_download_url: String::new(),
                digest: None,
                size: 1,
            },
            GithubAsset {
                name: "dogeCalendar_1.2.0_x64-setup.exe".into(),
                browser_download_url: String::new(),
                digest: None,
                size: 1,
            },
            GithubAsset {
                name: "dogeCalendar_1.2.0_aarch64.dmg".into(),
                browser_download_url: String::new(),
                digest: None,
                size: 1,
            },
        ];
        #[cfg(all(windows, target_arch = "x86_64"))]
        assert_eq!(
            asset_for_platform(&candidate).unwrap().name,
            "dogeCalendar_1.2.0_x64-setup.exe"
        );
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        assert_eq!(
            asset_for_platform(&candidate).unwrap().name,
            "dogeCalendar_1.2.0_aarch64.dmg"
        );
        #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
        assert!(asset_for_platform(&candidate).is_none());
    }
}
