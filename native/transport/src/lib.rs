use axum::{
    body::{Body, Bytes},
    extract::{Request, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{any, get, post},
    Json, Router,
};
use futures_util::StreamExt;
use rand::RngCore;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use std::{
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    fs::File,
    io::AsyncWriteExt,
    net::{lookup_host, TcpListener},
    sync::Mutex,
};
use url::{Host, Url};

const ACCESS_REFRESH_MARGIN: u64 = 30;
const MAX_URL_BYTES: usize = 2048;
const MAX_CONNECT_META_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredCredential {
    refresh_token: String,
    user: PublicUser,
}

#[cfg(target_os = "linux")]
async fn store_refresh_credential(server: &str, credential: &StoredCredential) -> Result<(), ()> {
    let keyring = oo7::Keyring::host().await.map_err(|_| ())?;
    if keyring.is_locked().await.map_err(|_| ())? {
        return Err(());
    }
    let secret = serde_json::to_vec(credential).map_err(|_| ())?;
    keyring
        .create_item(
            "DumpBox native refresh credential",
            &[("application", "com.dumpbox.client"), ("server", server)],
            secret,
            true,
        )
        .await
        .map_err(|_| ())
}

#[cfg(not(target_os = "linux"))]
async fn store_refresh_credential(_server: &str, _credential: &StoredCredential) -> Result<(), ()> {
    Err(())
}

#[cfg(target_os = "linux")]
async fn load_refresh_credential(server: &str) -> Result<Option<StoredCredential>, ()> {
    let keyring = oo7::Keyring::host().await.map_err(|_| ())?;
    if keyring.is_locked().await.map_err(|_| ())? {
        return Err(());
    }
    let items = keyring
        .search_items(&[("application", "com.dumpbox.client"), ("server", server)])
        .await
        .map_err(|_| ())?;
    let Some(item) = items.first() else {
        return Ok(None);
    };
    let secret = item.secret().await.map_err(|_| ())?;
    serde_json::from_slice(secret.as_ref())
        .map(Some)
        .map_err(|_| ())
}

#[cfg(not(target_os = "linux"))]
async fn load_refresh_credential(_server: &str) -> Result<Option<StoredCredential>, ()> {
    Err(())
}

#[cfg(target_os = "linux")]
async fn delete_refresh_credential(server: &str) -> Result<(), ()> {
    let keyring = oo7::Keyring::host().await.map_err(|_| ())?;
    if keyring.is_locked().await.map_err(|_| ())? {
        return Err(());
    }
    keyring
        .delete(&[("application", "com.dumpbox.client"), ("server", server)])
        .await
        .map_err(|_| ())
}

#[cfg(not(target_os = "linux"))]
async fn delete_refresh_credential(_server: &str) -> Result<(), ()> {
    Err(())
}

/// The remembered server URL is configuration, not a credential, so it lives
/// in a small 0600 JSON file in the app config dir rather than the keyring.
/// Auth stays separately in the OS keyring, keyed by this same URL.
fn write_remembered_server(config_path: &Option<PathBuf>, url: &str) {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let Some(path) = config_path.as_ref() else {
            return;
        };
        if url.is_empty() || url.len() > MAX_URL_BYTES {
            return;
        }
        if let Some(parent) = path.parent() {
            if std::fs::create_dir_all(parent).is_err() {
                return;
            }
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
        let temp = path.with_extension("tmp");
        let result = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temp)
            .and_then(|mut file| {
                let payload = serde_json::json!({ "serverUrl": url }).to_string();
                file.write_all(payload.as_bytes())?;
                file.flush()?;
                std::fs::rename(&temp, path)
            });
        if result.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
    }
    #[cfg(not(unix))]
    let _ = (config_path, url);
}

fn read_remembered_server(config_path: &Option<PathBuf>) -> Option<String> {
    let path = config_path.as_ref()?;
    let bytes = std::fs::read(path).ok()?;
    if bytes.len() > MAX_URL_BYTES + 128 {
        return None;
    }
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let url = value.get("serverUrl")?.as_str()?.to_owned();
    if url.is_empty() || url.len() > MAX_URL_BYTES {
        return None;
    }
    Some(url)
}

fn clear_remembered_server(config_path: &Option<PathBuf>) {
    if let Some(path) = config_path.as_ref() {
        let _ = std::fs::remove_file(path);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PublicUser {
    pub id: i64,
    pub username: String,
    pub role: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TokenResponse {
    #[serde(rename = "accessToken")]
    access_token: String,
    #[serde(rename = "refreshToken")]
    refresh_token: String,
    #[serde(rename = "expiresIn")]
    expires_in: u64,
    user: PublicUser,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ApiEnvelope<T> {
    data: T,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeState {
    pub connected: bool,
    pub authenticated: bool,
    pub server: Option<String>,
    pub user: Option<PublicUser>,
    pub session_persisted: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectBody {
    server_url: String,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginBody {
    username: String,
    password: String,
    device_name: Option<String>,
}
#[derive(Clone)]
struct RemoteServer {
    base_url: Url,
    client: reqwest::Client,
}
#[derive(Clone)]
struct NativeTokens {
    access: String,
    refresh: String,
    expires_at: u64,
    user: PublicUser,
    persisted: bool,
}
#[derive(Clone)]
struct Connection {
    remote: RemoteServer,
    tokens: Option<NativeTokens>,
    credential_storage: bool,
}

#[derive(Clone)]
pub struct GatewayState {
    secret: Arc<[u8; 32]>,
    local_origin: Arc<str>,
    static_root: Arc<PathBuf>,
    connection: Arc<Mutex<Option<Connection>>>,
    credential_storage: bool,
    config_path: Arc<Option<PathBuf>>,
}

pub struct Gateway {
    pub state: GatewayState,
    pub listener: TcpListener,
    pub origin: String,
}

fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn constant_time_equal(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}
fn gateway_cookie(secret: &[u8; 32]) -> String {
    secret.iter().map(|byte| format!("{byte:02x}")).collect()
}
fn private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || (a == 100 && (64..=127).contains(&b))
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
                || v6
                    .to_ipv4_mapped()
                    .is_some_and(|v4| private_ip(IpAddr::V4(v4)))
        }
    }
}

/// Normalize a configured server and pin DNS answers into its HTTP client.
/// HTTP is restricted to private/local addresses. HTTPS keeps reqwest's default
/// certificate and hostname validation. Redirects are never followed.
async fn prepare_server(input: &str) -> Result<RemoteServer, String> {
    let input = input.trim();
    if input.is_empty() || input.len() > MAX_URL_BYTES {
        return Err("Enter a valid DumpBox server address.".into());
    }
    let candidate = if input.contains("://") {
        input.to_owned()
    } else {
        format!("https://{input}")
    };
    let mut url = Url::parse(&candidate).map_err(|_| "Enter a valid DumpBox server address.")?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host_str().is_none()
        || url.username() != ""
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "Use an HTTP or HTTPS server address without credentials, query, or fragment.".into(),
        );
    }
    let host = url
        .host_str()
        .ok_or("Server address is missing a host.")?
        .to_owned();
    let port = url
        .port_or_known_default()
        .ok_or("Server address has an invalid port.")?;
    let domain_host = match url.host().ok_or("Server address is missing a host.")? {
        Host::Domain(domain) => Some(domain.to_owned()),
        Host::Ipv4(ip) => {
            url.set_host(Some(&ip.to_string()))
                .map_err(|_| "Server address has an invalid host.")?;
            None
        }
        Host::Ipv6(ip) => {
            url.set_host(Some(&format!("[{ip}]")))
                .map_err(|_| "Server address has an invalid host.")?;
            None
        }
    };
    let ip_host = host.trim_matches(['[', ']']).parse::<IpAddr>().ok();
    let resolved = if let Some(ip) = ip_host {
        vec![SocketAddr::new(ip, port)]
    } else {
        lookup_host((domain_host.as_deref().unwrap_or(&host), port))
            .await
            .map_err(|_| "Could not resolve the server address.")?
            .collect::<Vec<_>>()
    };
    if resolved.is_empty() {
        return Err("The server address did not resolve to an IP address.".into());
    }
    if url.scheme() == "http" && resolved.iter().any(|addr| !private_ip(addr.ip())) {
        return Err("Use HTTPS for servers outside your private network.".into());
    }
    // DNS pinning prevents a name from changing to another host after validation.
    let mut builder = reqwest::Client::builder()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .user_agent("DumpBox-Native/1.0");
    if let Some(domain) = domain_host.as_ref() {
        builder = builder.resolve_to_addrs(domain, &resolved);
    }
    let client = builder
        .build()
        .map_err(|_| "Could not initialize secure server transport.")?;
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(if path.is_empty() { "/" } else { &path });
    Ok(RemoteServer {
        base_url: url,
        client,
    })
}

impl Gateway {
    pub async fn bind(static_root: impl AsRef<Path>) -> Result<Self, String> {
        Self::bind_with_config(static_root, None).await
    }

    /// Bind with a durable location for the remembered server URL. The URL is
    /// configuration (not a credential) and the file is written 0600.
    pub async fn bind_with_config(
        static_root: impl AsRef<Path>,
        config_path: Option<PathBuf>,
    ) -> Result<Self, String> {
        Self::bind_inner(static_root, true, config_path).await
    }

    #[cfg(test)]
    async fn bind_with_credential_storage(
        static_root: impl AsRef<Path>,
        credential_storage: bool,
    ) -> Result<Self, String> {
        Self::bind_inner(static_root, credential_storage, None).await
    }

    async fn bind_inner(
        static_root: impl AsRef<Path>,
        credential_storage: bool,
        config_path: Option<PathBuf>,
    ) -> Result<Self, String> {
        let static_root = tokio::fs::canonicalize(static_root.as_ref())
            .await
            .map_err(|_| "Could not locate the native web client.")?;
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|_| "Could not start the secure local connection gateway.")?;
        let address = listener
            .local_addr()
            .map_err(|_| "Could not inspect the local gateway.")?;
        let origin = format!("http://127.0.0.1:{}", address.port());
        let mut bytes = [0u8; 32];
        rand::rng().fill_bytes(&mut bytes);
        Ok(Self {
            state: GatewayState {
                secret: Arc::new(bytes),
                local_origin: Arc::from(origin.clone()),
                static_root: Arc::new(static_root),
                connection: Arc::new(Mutex::new(None)),
                credential_storage,
                config_path: Arc::new(config_path),
            },
            listener,
            origin,
        })
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/dumpbox/api/native/state", get(native_state))
            .route("/dumpbox/api/native/connect", post(connect))
            .route("/dumpbox/api/native/login", post(login))
            .route("/dumpbox/api/native/disconnect", post(disconnect))
            .route("/dumpbox/api/session", get(session))
            .route("/dumpbox/api/logout", post(logout))
            .route("/dumpbox/api/{*path}", any(proxy))
            .fallback(static_asset)
            .with_state(self.state.clone())
    }

    pub async fn serve(self) -> Result<(), String> {
        let router = self.router();
        axum::serve(self.listener, router)
            .await
            .map_err(|_| "The local connection gateway stopped unexpectedly.".into())
    }
}

fn has_gateway_auth(state: &GatewayState, headers: &HeaderMap) -> bool {
    let expected = gateway_cookie(&state.secret);
    let Some(raw) = headers
        .get(header::COOKIE)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    raw.split(';')
        .filter_map(|part| part.trim().strip_prefix("dbx_gateway="))
        .any(|value| constant_time_equal(value.as_bytes(), expected.as_bytes()))
}

fn verify_local_request(
    state: &GatewayState,
    headers: &HeaderMap,
    mutation: bool,
) -> Result<(), Response> {
    let host = headers
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .unwrap_or_default();
    let expected_host = state
        .local_origin
        .strip_prefix("http://")
        .unwrap_or_default();
    if !host.eq_ignore_ascii_case(expected_host) {
        return Err((StatusCode::FORBIDDEN, "Local request rejected").into_response());
    }
    if mutation {
        let origin = headers.get(header::ORIGIN).and_then(|h| h.to_str().ok());
        if origin != Some(&state.local_origin) {
            return Err((StatusCode::FORBIDDEN, "Local request rejected").into_response());
        }
    }
    if !has_gateway_auth(state, headers) {
        return Err((StatusCode::UNAUTHORIZED, "Local connection required").into_response());
    }
    Ok(())
}

fn cookie_header(state: &GatewayState) -> String {
    format!(
        "dbx_gateway={}; HttpOnly; SameSite=Strict; Path=/",
        gateway_cookie(&state.secret)
    )
}

async fn native_state(State(state): State<GatewayState>, headers: HeaderMap) -> Response {
    if let Err(response) = verify_local_request(&state, &headers, false) {
        return response;
    }
    let mut connection = state.connection.lock().await;
    let payload = match connection.as_mut() {
        None => NativeState {
            connected: false,
            authenticated: false,
            // A remembered server is reported so the client can reconnect
            // automatically, but the session state stays independent: a URL
            // alone never grants access without a server-confirmed login.
            server: read_remembered_server(&state.config_path),
            user: None,
            session_persisted: false,
        },
        Some(value) => {
            let server = Some(value.remote.base_url.to_string());
            let mut authenticated = false;
            let mut user = None;
            match refresh_if_needed(value).await {
                Ok(access) => {
                    let validation = endpoint(&value.remote, "/api/v1/native/sessions");
                    match value
                        .remote
                        .client
                        .get(validation)
                        .bearer_auth(access)
                        .timeout(Duration::from_secs(8))
                        .send()
                        .await
                    {
                        Ok(response) if response.status().is_success() => {
                            authenticated = true;
                            user = value.tokens.as_ref().map(|t| t.user.clone());
                        }
                        Ok(response) if response.status() == reqwest::StatusCode::UNAUTHORIZED => {
                            value.tokens = None;
                            if value.credential_storage {
                                let _ =
                                    delete_refresh_credential(value.remote.base_url.as_str()).await;
                            }
                        }
                        // A temporary upstream error cannot invalidate a credential.
                        _ => {
                            authenticated = value.tokens.is_some();
                            user = value.tokens.as_ref().map(|t| t.user.clone());
                        }
                    }
                }
                Err(response) if response.status() == StatusCode::UNAUTHORIZED => {}
                Err(_) => {
                    authenticated = value.tokens.is_some();
                    user = value.tokens.as_ref().map(|t| t.user.clone());
                }
            }
            NativeState {
                connected: true,
                authenticated,
                server,
                user,
                session_persisted: value.tokens.as_ref().is_some_and(|t| t.persisted),
            }
        }
    };
    Json(ApiEnvelope { data: payload }).into_response()
}

async fn connect(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Json(body): Json<ConnectBody>,
) -> Response {
    if let Err(response) = verify_local_request(&state, &headers, true) {
        return response;
    }
    let remote = match prepare_server(&body.server_url).await {
        Ok(remote) => remote,
        Err(message) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(error("INVALID_SERVER_ADDRESS", &message)),
            )
                .into_response()
        }
    };
    let meta_url = endpoint(&remote, "/api/v1/native/meta");
    let result = remote
        .client
        .get(meta_url.clone())
        .timeout(Duration::from_secs(12))
        .send()
        .await;
    let response = match result {
        Ok(response) => response,
        Err(_) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(error(
                    "SERVER_UNAVAILABLE",
                    "Could not reach this DumpBox server securely.",
                )),
            )
                .into_response()
        }
    };
    if is_redirect_response(response.status()) {
        log_upstream_redirect(
            &Method::GET,
            &meta_url,
            response.status(),
            response.headers().get(header::LOCATION),
            "none",
        );
        return (
            StatusCode::BAD_GATEWAY,
            Json(error(
                "UNSAFE_REDIRECT",
                "The server redirected the compatibility check; verify its address.",
            )),
        )
            .into_response();
    }
    if !response.status().is_success() {
        return (
            StatusCode::BAD_GATEWAY,
            Json(error(
                "INCOMPATIBLE_SERVER",
                "This server does not provide the native DumpBox connection API.",
            )),
        )
            .into_response();
    }
    let bytes = match read_limited(response, MAX_CONNECT_META_BYTES).await {
        Ok(bytes) => bytes,
        Err(()) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(error(
                    "INVALID_SERVER_RESPONSE",
                    "The server returned an invalid compatibility response.",
                )),
            )
                .into_response()
        }
    };
    let parsed: serde_json::Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(error(
                    "INVALID_SERVER_RESPONSE",
                    "The server returned an invalid compatibility response.",
                )),
            )
                .into_response()
        }
    };
    if parsed.pointer("/data/protocol").and_then(|v| v.as_str()) != Some("native-session-v1") {
        return (
            StatusCode::BAD_GATEWAY,
            Json(error(
                "INCOMPATIBLE_SERVER",
                "This server does not support the required native session protocol.",
            )),
        )
            .into_response();
    }
    let stored = if state.credential_storage {
        load_refresh_credential(remote.base_url.as_str())
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    // Only a fully validated, reachable server becomes the remembered URL.
    write_remembered_server(&state.config_path, remote.base_url.as_str());
    *state.connection.lock().await = Some(Connection {
        remote: remote.clone(),
        tokens: stored.map(|credential| NativeTokens {
            access: String::new(),
            refresh: credential.refresh_token,
            expires_at: 0,
            user: credential.user,
            persisted: true,
        }),
        credential_storage: state.credential_storage,
    });
    (
        StatusCode::OK,
        [(header::SET_COOKIE, cookie_header(&state))],
        Json(ApiEnvelope {
            data: serde_json::json!({"connected":true,"server":remote.base_url.to_string()}),
        }),
    )
        .into_response()
}

async fn login(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Json(body): Json<LoginBody>,
) -> Response {
    if let Err(response) = verify_local_request(&state, &headers, true) {
        return response;
    }
    if body.username.len() > 32 || body.password.is_empty() || body.password.len() > 4096 {
        return (
            StatusCode::BAD_REQUEST,
            Json(error(
                "INVALID_CREDENTIALS",
                "Enter a valid username and password.",
            )),
        )
            .into_response();
    }
    let mut slot = state.connection.lock().await;
    let Some(connection) = slot.as_mut() else {
        return (
            StatusCode::CONFLICT,
            Json(error(
                "SERVER_NOT_CONNECTED",
                "Connect to a server before signing in.",
            )),
        )
            .into_response();
    };
    let url = endpoint(&connection.remote, "/api/v1/native/login");
    let request_url = url.clone();
    let device_name = body
        .device_name
        .unwrap_or_else(|| "DumpBox native client".to_owned());
    let result = connection.remote.client.post(url).json(&serde_json::json!({"username":body.username,"password":body.password,"deviceName":device_name})).timeout(Duration::from_secs(30)).send().await;
    let response = match result {
        Ok(response) => response,
        Err(_) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(error(
                    "SERVER_UNAVAILABLE",
                    "Could not reach the server. Check the address and connection.",
                )),
            )
                .into_response()
        }
    };
    if is_redirect_response(response.status()) {
        log_upstream_redirect(
            &Method::POST,
            &request_url,
            response.status(),
            response.headers().get(header::LOCATION),
            "none",
        );
        return (
            StatusCode::BAD_GATEWAY,
            Json(error(
                "UNSAFE_REDIRECT",
                "The server redirected the sign-in request.",
            )),
        )
            .into_response();
    }
    let status = response.status();
    if !status.is_success() {
        let (code, message) = if status == StatusCode::UNAUTHORIZED {
            ("INVALID_CREDENTIALS", "Invalid username or password.")
        } else if status == StatusCode::TOO_MANY_REQUESTS {
            (
                "TOO_MANY_ATTEMPTS",
                "Too many sign-in attempts. Try again later.",
            )
        } else {
            (
                "SIGN_IN_FAILED",
                "Sign-in could not be completed. Try again.",
            )
        };
        return (status, Json(error(code, message))).into_response();
    }
    let payload: Result<ApiEnvelope<TokenResponse>, ()> =
        read_limited(response, MAX_CONNECT_META_BYTES)
            .await
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .ok_or(());
    let payload = match payload {
        Ok(value) => value,
        Err(_) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(error(
                    "INVALID_SERVER_RESPONSE",
                    "The server returned an invalid sign-in response.",
                )),
            )
                .into_response()
        }
    };
    let tokens = payload.data;
    let user = tokens.user.clone();
    let credential = StoredCredential {
        refresh_token: tokens.refresh_token.clone(),
        user: user.clone(),
    };
    let persisted = state.credential_storage
        && store_refresh_credential(connection.remote.base_url.as_str(), &credential)
            .await
            .is_ok();
    connection.tokens = Some(NativeTokens {
        access: tokens.access_token,
        refresh: tokens.refresh_token,
        expires_at: now_seconds().saturating_add(tokens.expires_in),
        user: user.clone(),
        persisted,
    });
    (
        StatusCode::OK,
        [(header::SET_COOKIE, cookie_header(&state))],
        Json(ApiEnvelope {
            data: serde_json::json!({"user":user,"sessionPersisted":persisted}),
        }),
    )
        .into_response()
}

async fn disconnect(State(state): State<GatewayState>, headers: HeaderMap) -> Response {
    if let Err(response) = verify_local_request(&state, &headers, true) {
        return response;
    }
    let mut slot = state.connection.lock().await;
    let mut credential_removed = true;
    if let Some(connection) = slot.as_mut() {
        let server = connection.remote.base_url.to_string();
        let had_persisted_credential = connection
            .tokens
            .as_ref()
            .is_some_and(|tokens| tokens.persisted);
        revoke(connection).await;
        // Always try to clean up stale keyring items, but only report failure
        // when this session actually had a persisted credential. A fresh
        // in-memory session on a locked/absent keyring must still disconnect.
        if state.credential_storage {
            let removed = delete_refresh_credential(&server).await.is_ok();
            if had_persisted_credential {
                credential_removed = removed;
            }
        }
    }
    *slot = None;
    if !credential_removed {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(error(
                "CREDENTIAL_STORAGE_UNAVAILABLE",
                "Disconnected in memory, but the saved session could not be removed. Unlock the desktop keyring and try disconnecting again.",
            )),
        )
            .into_response();
    }
    // An explicit Switch server clears the URL so the next launch starts at
    // the connect form. Sign-out (logout) deliberately keeps it.
    clear_remembered_server(&state.config_path);
    Json(ApiEnvelope {
        data: serde_json::json!({"disconnected":true}),
    })
    .into_response()
}

async fn session(State(state): State<GatewayState>, headers: HeaderMap) -> Response {
    if let Err(response) = verify_local_request(&state, &headers, false) {
        return response;
    }
    let connection = state.connection.lock().await;
    if let Some(value) = connection.as_ref() {
        if let Some(tokens) = value.tokens.as_ref() {
            return Json(serde_json::json!({"authenticated":true,"user":tokens.user}))
                .into_response();
        }
    }
    Json(serde_json::json!({"authenticated":false,"setup":false})).into_response()
}

async fn logout(State(state): State<GatewayState>, headers: HeaderMap) -> Response {
    if let Err(response) = verify_local_request(&state, &headers, true) {
        return response;
    }
    let mut connection = state.connection.lock().await;
    let mut credential_removed = true;
    if let Some(value) = connection.as_mut() {
        let server = value.remote.base_url.to_string();
        let had_persisted_credential = value.tokens.as_ref().is_some_and(|tokens| tokens.persisted);
        revoke(value).await;
        value.tokens = None;
        // Match disconnect(): always attempt cleanup of stale keyring items,
        // but a locked/absent keyring must not turn a fresh in-memory logout
        // into 503. Failures matter only for a genuinely persisted credential.
        if state.credential_storage {
            let removed = delete_refresh_credential(&server).await.is_ok();
            if had_persisted_credential {
                credential_removed = removed;
            }
        }
    }
    if !credential_removed {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(error(
                "CREDENTIAL_STORAGE_UNAVAILABLE",
                "Signed out in memory, but the saved session could not be removed. Unlock the desktop keyring and try signing out again.",
            )),
        )
            .into_response();
    }
    Json(serde_json::json!({"ok":true})).into_response()
}

async fn revoke(connection: &mut Connection) {
    if let Some(tokens) = connection.tokens.take() {
        let url = endpoint(&connection.remote, "/api/v1/native/logout");
        let _ = connection
            .remote
            .client
            .post(url)
            .bearer_auth(tokens.access)
            .timeout(Duration::from_secs(5))
            .send()
            .await;
    }
}

async fn refresh_if_needed(connection: &mut Connection) -> Result<String, Response> {
    let Some(tokens) = connection.tokens.as_ref() else {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(error("UNAUTHENTICATED", "Sign in to continue.")),
        )
            .into_response());
    };
    if tokens.expires_at > now_seconds().saturating_add(ACCESS_REFRESH_MARGIN) {
        return Ok(tokens.access.clone());
    }
    let refresh = tokens.refresh.clone();
    let url = endpoint(&connection.remote, "/api/v1/native/refresh");
    let request_url = url.clone();
    let response = connection
        .remote
        .client
        .post(url)
        .json(&serde_json::json!({"refreshToken":refresh}))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| {
            (
                StatusCode::BAD_GATEWAY,
                Json(error(
                    "SERVER_UNAVAILABLE",
                    "The server is unavailable. Reconnect and try again.",
                )),
            )
                .into_response()
        })?;
    let status = response.status();
    if is_redirect_response(status) {
        log_upstream_redirect(
            &Method::POST,
            &request_url,
            status,
            response.headers().get(header::LOCATION),
            "bearer-refresh",
        );
    }
    let payload: Result<ApiEnvelope<TokenResponse>, ()> =
        read_limited(response, MAX_CONNECT_META_BYTES)
            .await
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .ok_or(());
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        connection.tokens = None;
        if connection.credential_storage {
            let _ = delete_refresh_credential(connection.remote.base_url.as_str()).await;
        }
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(error(
                "SESSION_EXPIRED",
                "Your native session expired. Sign in again.",
            )),
        )
            .into_response());
    }
    if !status.is_success() {
        return Err((
            StatusCode::BAD_GATEWAY,
            Json(error(
                "SERVER_UNAVAILABLE",
                "The server could not refresh your session. Check the connection and try again.",
            )),
        )
            .into_response());
    }
    let payload = payload.map_err(|_| {
        (
            StatusCode::BAD_GATEWAY,
            Json(error(
                "INVALID_SERVER_RESPONSE",
                "The server returned an invalid refresh response.",
            )),
        )
            .into_response()
    })?;
    let data = payload.data;
    let access = data.access_token.clone();
    let credential = StoredCredential {
        refresh_token: data.refresh_token.clone(),
        user: data.user.clone(),
    };
    let persisted = connection.credential_storage
        && store_refresh_credential(connection.remote.base_url.as_str(), &credential)
            .await
            .is_ok();
    if connection.credential_storage && !persisted {
        let _ = delete_refresh_credential(connection.remote.base_url.as_str()).await;
    }
    connection.tokens = Some(NativeTokens {
        access: data.access_token,
        refresh: data.refresh_token,
        expires_at: now_seconds().saturating_add(data.expires_in),
        user: data.user,
        persisted,
    });
    Ok(access)
}

async fn proxy(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    request: Request,
) -> Response {
    if let Err(response) = verify_local_request(
        &state,
        &headers,
        request.method() != Method::GET
            && request.method() != Method::HEAD
            && request.method() != Method::OPTIONS,
    ) {
        return response;
    }
    let mut slot = state.connection.lock().await;
    let Some(connection) = slot.as_mut() else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(error(
                "SERVER_NOT_CONNECTED",
                "Connect to a DumpBox server first.",
            )),
        )
            .into_response();
    };
    let local_path = request.uri().path().to_owned();
    if local_path.contains("..") || local_path.contains('\\') {
        return (StatusCode::BAD_REQUEST, "Invalid request path").into_response();
    }
    let access = match refresh_if_needed(connection).await {
        Ok(access) => access,
        Err(response) => return response,
    };
    let remote = connection.remote.clone();
    drop(slot);
    let remote_path = local_path.strip_prefix("/dumpbox").unwrap_or(&local_path);
    let mut url = endpoint(&remote, remote_path);
    if let Some(query) = request.uri().query() {
        url.set_query(Some(query));
    }
    let method = request.method().clone();
    let peer_token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .filter(|value| value.starts_with("LocalDrop "));
    let request_url = url.clone();
    let mut builder = remote.client.request(method.clone(), url);
    builder = if let Some(peer_token) = peer_token {
        builder.header(header::AUTHORIZATION, peer_token)
    } else {
        builder.bearer_auth(access)
    };
    for name in [
        header::ACCEPT,
        header::CONTENT_TYPE,
        header::CONTENT_LENGTH,
        header::RANGE,
        header::IF_RANGE,
        header::IF_NONE_MATCH,
        header::IF_MODIFIED_SINCE,
        header::CACHE_CONTROL,
    ] {
        if let Some(value) = headers.get(&name) {
            builder = builder.header(name, value);
        }
    }
    let body = request.into_body();
    if !matches!(method, Method::GET | Method::HEAD | Method::OPTIONS) {
        builder = builder.body(reqwest::Body::wrap_stream(body.into_data_stream()));
    }
    if !local_path.ends_with("/api/events") {
        builder = builder.timeout(Duration::from_secs(2 * 60 * 60));
    }
    let upstream = match builder.send().await {
        Ok(response) => response,
        Err(_) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(error(
                    "UPSTREAM_UNAVAILABLE",
                    "The server connection was interrupted.",
                )),
            )
                .into_response()
        }
    };
    if is_redirect_response(upstream.status()) {
        log_upstream_redirect(
            &method,
            &request_url,
            upstream.status(),
            upstream.headers().get(header::LOCATION),
            if peer_token.is_some() {
                "localdrop"
            } else {
                "bearer"
            },
        );
        return (
            StatusCode::BAD_GATEWAY,
            Json(error(
                "UNSAFE_REDIRECT",
                "The server redirected a request; reconnect using its final address.",
            )),
        )
            .into_response();
    }
    let status = upstream.status();
    let source_headers = upstream.headers().clone();
    let stream = upstream
        .bytes_stream()
        .map(|chunk| chunk.map_err(std::io::Error::other));
    let mut response = Response::new(Body::from_stream(stream));
    *response.status_mut() =
        StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let allowed = [
        header::CONTENT_TYPE,
        header::CONTENT_LENGTH,
        header::CONTENT_DISPOSITION,
        header::CONTENT_SECURITY_POLICY,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
        header::ETAG,
        header::LAST_MODIFIED,
        header::CACHE_CONTROL,
        header::RETRY_AFTER,
        header::X_CONTENT_TYPE_OPTIONS,
        header::X_FRAME_OPTIONS,
        HeaderName::from_static("x-request-id"),
        HeaderName::from_static("x-dumpbox-api-version"),
    ];
    for name in allowed {
        if let Some(value) = source_headers.get(&name) {
            response.headers_mut().insert(name, value.clone());
        }
    }
    response
}

/// Streams one authorized file from the selected server into a caller-owned
/// temporary file. Neither the destination path nor any credential is supplied
/// by the WebView; callers choose the path through the native save dialog.
pub async fn download_file_to<F, C>(
    state: &GatewayState,
    file_id: i64,
    output: &mut File,
    on_progress: F,
    is_cancelled: C,
) -> Result<u64, String>
where
    F: FnMut(u64, Option<u64>),
    C: Fn() -> bool,
{
    if file_id <= 0 {
        return Err("Invalid file selection.".into());
    }
    let (remote, access) = authenticated_remote(state).await?;
    let url = endpoint(&remote, &format!("/api/files/{file_id}/download"));
    let response = remote
        .client
        .get(url.clone())
        .bearer_auth(access)
        .timeout(Duration::from_secs(2 * 60 * 60))
        .send()
        .await
        .map_err(|_| "The server connection was interrupted.".to_owned())?;
    stream_download(
        response,
        &Method::GET,
        &url,
        output,
        on_progress,
        is_cancelled,
    )
    .await
}

pub async fn download_zip_to<F, C>(
    state: &GatewayState,
    files: Vec<i64>,
    folders: Vec<String>,
    output: &mut File,
    on_progress: F,
    is_cancelled: C,
) -> Result<u64, String>
where
    F: FnMut(u64, Option<u64>),
    C: Fn() -> bool,
{
    if files.len() > 256 || folders.len() > 256 || files.iter().any(|id| *id <= 0) {
        return Err("The ZIP selection is invalid or exceeds the 256 file limit.".into());
    }
    for folder in &folders {
        if folder.is_empty()
            || folder.len() > 1024
            || folder.starts_with('/')
            || folder.contains('\\')
            || folder
                .split('/')
                .any(|part| part.is_empty() || part == "." || part == "..")
        {
            return Err("The ZIP folder selection is invalid.".into());
        }
    }
    if files.is_empty() && folders.is_empty() {
        return Err("Select files before downloading a ZIP.".into());
    }
    let (remote, access) = authenticated_remote(state).await?;
    let url = endpoint(&remote, "/api/files/zip");
    let response = remote
        .client
        .post(url.clone())
        .bearer_auth(access)
        .json(&serde_json::json!({ "files": files, "folders": folders }))
        .timeout(Duration::from_secs(2 * 60 * 60))
        .send()
        .await
        .map_err(|_| "The server connection was interrupted.".to_owned())?;
    stream_download(
        response,
        &Method::POST,
        &url,
        output,
        on_progress,
        is_cancelled,
    )
    .await
}

async fn authenticated_remote(state: &GatewayState) -> Result<(RemoteServer, String), String> {
    let mut slot = state.connection.lock().await;
    let connection = slot
        .as_mut()
        .ok_or_else(|| "Connect to a DumpBox server first.".to_owned())?;
    let access = refresh_if_needed(connection)
        .await
        .map_err(|_| "Your native session expired or the server is unavailable.".to_owned())?;
    Ok((connection.remote.clone(), access))
}

async fn stream_download<F, C>(
    response: reqwest::Response,
    method: &Method,
    url: &Url,
    output: &mut File,
    mut on_progress: F,
    is_cancelled: C,
) -> Result<u64, String>
where
    F: FnMut(u64, Option<u64>),
    C: Fn() -> bool,
{
    let status = response.status();
    if is_redirect_response(status) {
        log_upstream_redirect(
            method,
            &url,
            status,
            response.headers().get(header::LOCATION),
            "bearer",
        );
        return Err("The server redirected this download; no data was saved.".into());
    }
    if !status.is_success() {
        return Err(match status {
            reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN => {
                "You no longer have permission to download this file.".into()
            }
            reqwest::StatusCode::NOT_FOUND => "This file is no longer available.".into(),
            _ => "The server could not provide this file.".into(),
        });
    }
    let total = response.content_length();
    let mut received = 0_u64;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if is_cancelled() {
            return Err("Download cancelled.".into());
        }
        let chunk = chunk.map_err(|_| "The download was interrupted.".to_owned())?;
        output
            .write_all(&chunk)
            .await
            .map_err(|_| "The selected destination is unavailable or not writable.".to_owned())?;
        received = received.saturating_add(chunk.len() as u64);
        on_progress(received, total);
    }
    if is_cancelled() {
        return Err("Download cancelled.".into());
    }
    output
        .flush()
        .await
        .map_err(|_| "The selected destination is unavailable or not writable.".to_owned())?;
    if total.is_some_and(|expected| expected != received) {
        return Err("The download ended before all file data arrived.".into());
    }
    Ok(received)
}

fn endpoint(remote: &RemoteServer, path: &str) -> Url {
    let base = remote.base_url.path().trim_end_matches('/');
    let suffix = if path.starts_with('/') {
        path
    } else {
        &format!("/{path}")
    };
    let joined = if base.is_empty() || base == "/" {
        suffix.to_owned()
    } else {
        format!("{base}{suffix}")
    };
    let mut url = remote.base_url.clone();
    url.set_path(&joined);
    url
}

fn error(code: &str, message: &str) -> serde_json::Value {
    serde_json::json!({"error":{"code":code,"message":message}})
}

fn is_redirect_response(status: reqwest::StatusCode) -> bool {
    matches!(
        status,
        reqwest::StatusCode::MULTIPLE_CHOICES
            | reqwest::StatusCode::MOVED_PERMANENTLY
            | reqwest::StatusCode::FOUND
            | reqwest::StatusCode::SEE_OTHER
            | reqwest::StatusCode::USE_PROXY
            | reqwest::StatusCode::TEMPORARY_REDIRECT
            | reqwest::StatusCode::PERMANENT_REDIRECT
    )
}

/// Log only enough redirect metadata to diagnose routing mistakes. Query
/// values, credentials, cookies, and response bodies are deliberately omitted.
fn log_upstream_redirect(
    method: &Method,
    request_url: &Url,
    status: reqwest::StatusCode,
    location: Option<&HeaderValue>,
    auth_mode: &str,
) {
    let destination = location
        .and_then(|value| value.to_str().ok())
        .and_then(|value| request_url.join(value).ok());
    let (destination_origin, destination_path) = destination
        .as_ref()
        .map(|url| (url.origin().ascii_serialization(), url.path().to_owned()))
        .unwrap_or_else(|| ("unavailable".into(), "unavailable".into()));
    eprintln!(
        "[dumpbox-native-redirect] method={} request_origin={} request_path={} status={} destination_origin={} destination_path={} authorization={}",
        method,
        request_url.origin().ascii_serialization(),
        request_url.path(),
        status,
        destination_origin,
        destination_path,
        auth_mode,
    );
}

async fn read_limited(mut response: reqwest::Response, max_bytes: usize) -> Result<Vec<u8>, ()> {
    if response
        .content_length()
        .is_some_and(|length| length > max_bytes as u64)
    {
        return Err(());
    }
    let mut output = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
        if output.len().saturating_add(chunk.len()) > max_bytes {
            return Err(());
        }
        output.extend_from_slice(&chunk);
    }
    Ok(output)
}

async fn static_asset(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    request: Request,
) -> Response {
    let path = request.uri().path();
    if !matches!(request.method(), &Method::GET | &Method::HEAD) {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let expected_host = state
        .local_origin
        .strip_prefix("http://")
        .unwrap_or_default();
    if !host.eq_ignore_ascii_case(expected_host) {
        return StatusCode::FORBIDDEN.into_response();
    }
    // The marker is generated by the gateway, never loaded from the bundle.
    // Resolve it before filesystem checks so a missing file cannot break native mode.
    if path == "/dumpbox/native-runtime.js" {
        return (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
                (header::CACHE_CONTROL, "no-store"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            ],
            "window.__DUMPBOX_NATIVE__=true;",
        )
            .into_response();
    }
    let mut normalized = if path == "/" || path == "/dumpbox" || path == "/dumpbox/" {
        "index.html".to_owned()
    } else {
        path.trim_start_matches("/dumpbox/")
            .trim_start_matches('/')
            .to_owned()
    };
    if normalized
        .split('/')
        .any(|segment| segment == ".." || segment.is_empty())
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let target = state.static_root.join(&normalized);
    let canonical = match tokio::fs::canonicalize(&target).await {
        Ok(path) => path,
        Err(_) if matches!(normalized.as_str(), value if value.starts_with("s/") || value.starts_with("n/") || value.starts_with("r/")) =>
        {
            normalized = "index.html".to_owned();
            match tokio::fs::canonicalize(state.static_root.join("index.html")).await {
                Ok(path) => path,
                Err(_) => return StatusCode::NOT_FOUND.into_response(),
            }
        }
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };
    if !canonical.starts_with(state.static_root.as_ref()) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(bytes) = tokio::fs::read(canonical).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut bytes = bytes;
    if normalized == "index.html" {
        let html = String::from_utf8_lossy(&bytes).replace(
            "</head>",
            "<script src=\"/dumpbox/native-runtime.js\"></script></head>",
        );
        bytes = html.into_bytes();
    }
    let mime = match Path::new(&normalized)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
    {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "woff2" => "font/woff2",
        "json" => "application/json",
        _ => "application/octet-stream",
    };
    let mut response = (StatusCode::OK, [
        (header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, "no-cache"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"), (header::REFERRER_POLICY, "no-referrer"),
        (header::X_FRAME_OPTIONS, "DENY"),
        (header::CONTENT_SECURITY_POLICY, "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'")
    ], Bytes::from(bytes)).into_response();
    // Each app launch gets a random, JavaScript-inaccessible gateway credential.
    if normalized == "index.html" {
        response.headers_mut().append(
            header::SET_COOKIE,
            HeaderValue::from_str(&cookie_header(&state)).unwrap(),
        );
    }
    let _ = headers;
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn secret_service_round_trips_and_deletes_a_disposable_native_credential() {
        if std::env::var_os("DUMPBOX_TEST_DISABLE_SECRET_SERVICE").is_some() {
            eprintln!("Skipping Secret Service integration: disabled for headless CI.");
            return;
        }
        let server = format!("https://phase3-test-{}.invalid/", rand::random::<u64>());
        let credential = StoredCredential {
            refresh_token: "disposable-phase3-refresh-token".to_owned(),
            user: PublicUser {
                id: -1,
                username: "phase3-disposable".to_owned(),
                role: "USER".to_owned(),
            },
        };

        store_refresh_credential(&server, &credential)
            .await
            .expect("the current desktop Secret Service is available and unlocked");
        let restored = load_refresh_credential(&server)
            .await
            .expect("credential lookup succeeds")
            .expect("credential is present");
        assert_eq!(restored.refresh_token, credential.refresh_token);
        assert_eq!(restored.user, credential.user);
        delete_refresh_credential(&server)
            .await
            .expect("disposable credential can be deleted");
        assert!(load_refresh_credential(&server)
            .await
            .expect("credential lookup succeeds after deletion")
            .is_none());
    }
    use axum::{body::to_bytes, routing::any};
    use futures_util::stream;
    use sha2::{Digest, Sha256};
    use std::{
        fs,
        sync::atomic::{AtomicU64, Ordering},
    };
    use tokio::io::AsyncReadExt;
    use tower::ServiceExt;

    static NEXT_TEMP: AtomicU64 = AtomicU64::new(1);

    fn temp_root() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "dumpbox-native-gateway-test-{}-{}",
            std::process::id(),
            NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).unwrap();
        fs::write(
            path.join("index.html"),
            "<!doctype html><html><head></head><body>client</body></html>",
        )
        .unwrap();
        path
    }

    fn local_headers(origin: &str, cookie: &str, mutation: bool) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::HOST,
            HeaderValue::from_str(origin.trim_start_matches("http://")).unwrap(),
        );
        headers.insert(header::COOKIE, HeaderValue::from_str(cookie).unwrap());
        if mutation {
            headers.insert(header::ORIGIN, HeaderValue::from_str(origin).unwrap());
        }
        headers
    }

    fn local_request(
        method: Method,
        uri: &str,
        origin: &str,
        cookie: &str,
        mutation: bool,
    ) -> axum::http::request::Builder {
        let mut builder = Request::builder().method(method).uri(uri);
        for (name, value) in local_headers(origin, cookie, mutation) {
            if let Some(name) = name {
                builder = builder.header(name, value);
            }
        }
        builder
    }

    async fn mock_upstream(request: Request) -> Response {
        let path = request.uri().path();
        match (request.method().clone(), path) {
            (Method::GET, "/dumpbox/api/v1/native/meta") => {
                Json(serde_json::json!({"data":{"protocol":"native-session-v1"}})).into_response()
            }
            (Method::POST, "/dumpbox/api/v1/native/login") => {
                let body = to_bytes(request.into_body(), 4096).await.unwrap();
                let login: serde_json::Value = serde_json::from_slice(&body).unwrap();
                if login["username"] == "bad" {
                    return (
                        StatusCode::UNAUTHORIZED,
                        Json(serde_json::json!({"error":{"code":"INVALID_CREDENTIALS"}})),
                    )
                        .into_response();
                }
                let refresh = if login["username"] == "offline" {
                    "dbx_nat_refresh_unavailable"
                } else {
                    "dbx_nat_refresh_example"
                };
                Json(serde_json::json!({"data":{"accessToken":"dbx_nat_access_example","refreshToken":refresh,"expiresIn":0,"refreshExpiresAt":9999999999u64,"user":{"id":1,"username":"tester","role":"ADMIN"}}})).into_response()
            }
            (Method::POST, "/dumpbox/api/v1/native/refresh") => {
                let body = to_bytes(request.into_body(), 4096).await.unwrap();
                let refresh: serde_json::Value = serde_json::from_slice(&body).unwrap();
                if refresh["refreshToken"] == "dbx_nat_refresh_unavailable" {
                    return (
                        StatusCode::SERVICE_UNAVAILABLE,
                        Json(serde_json::json!({"error":{"code":"TEMPORARY"}})),
                    )
                        .into_response();
                }
                assert_eq!(refresh["refreshToken"], "dbx_nat_refresh_example");
                Json(serde_json::json!({"data":{"accessToken":"dbx_nat_access_rotated","refreshToken":"dbx_nat_refresh_rotated","expiresIn":600,"user":{"id":1,"username":"tester","role":"ADMIN"}}})).into_response()
            }
            (Method::GET, "/dumpbox/api/v1/native/sessions") => {
                assert_eq!(
                    request
                        .headers()
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok()),
                    Some("Bearer dbx_nat_access_rotated")
                );
                Json(serde_json::json!({"data":[]})).into_response()
            }
            (Method::POST, "/dumpbox/api/v1/native/logout") => {
                Json(serde_json::json!({"data":{"loggedOut":true}})).into_response()
            }
            (Method::GET, "/dumpbox/api/files") => {
                assert_eq!(
                    request
                        .headers()
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok()),
                    Some("Bearer dbx_nat_access_rotated")
                );
                if request
                    .headers()
                    .get(header::IF_NONE_MATCH)
                    .and_then(|value| value.to_str().ok())
                    == Some("\"files-v1\"")
                {
                    Response::builder()
                        .status(StatusCode::NOT_MODIFIED)
                        .header(header::ETAG, "\"files-v1\"")
                        .body(Body::empty())
                        .unwrap()
                } else {
                    Response::builder()
                        .header(header::ETAG, "\"files-v1\"")
                        .header(header::CACHE_CONTROL, "private, no-cache")
                        .body(Body::from(r#"{"files":[]}"#))
                        .unwrap()
                }
            }
            (Method::GET, "/dumpbox/api/files/9/preview") => {
                assert_eq!(
                    request
                        .headers()
                        .get(header::RANGE)
                        .and_then(|v| v.to_str().ok()),
                    Some("bytes=0-3")
                );
                (
                    StatusCode::PARTIAL_CONTENT,
                    [
                        (header::CONTENT_TYPE, "application/octet-stream"),
                        (header::CONTENT_RANGE, "bytes 0-3/10"),
                        (header::ACCEPT_RANGES, "bytes"),
                    ],
                    Bytes::from_static(b"0123"),
                )
                    .into_response()
            }
            (Method::GET, "/dumpbox/api/files/10/preview") => Response::builder()
                .header(header::CONTENT_TYPE, "image/svg+xml")
                .header(
                    header::CONTENT_SECURITY_POLICY,
                    "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
                )
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                .body(Body::from("<svg/>"))
                .unwrap(),
            (Method::GET, "/dumpbox/api/files/11/download") => {
                const CHUNK: usize = 64 * 1024;
                const CHUNKS: usize = 512;
                let chunks = (0..CHUNKS)
                    .map(|_| Ok::<Bytes, std::io::Error>(Bytes::from(vec![b'x'; CHUNK])));
                Response::builder()
                    .header(header::CONTENT_TYPE, "application/octet-stream")
                    .header(header::CONTENT_LENGTH, CHUNK * CHUNKS)
                    .body(Body::from_stream(stream::iter(chunks)))
                    .unwrap()
            }
            (Method::POST, "/dumpbox/api/upload") => {
                assert_eq!(
                    request
                        .headers()
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok()),
                    Some("Bearer dbx_nat_access_rotated")
                );
                let mut body = request.into_body().into_data_stream();
                let mut count = 0usize;
                while let Some(chunk) = body.next().await {
                    count += chunk.unwrap().len();
                }
                Json(serde_json::json!({"receivedBytes":count})).into_response()
            }
            (Method::GET, "/dumpbox/api/events") => {
                let stream = stream::iter(vec![Ok::<Bytes, std::io::Error>(Bytes::from_static(
                    b"event: change\ndata: {\"kind\":\"files\"}\n\n",
                ))]);
                Response::builder()
                    .header(header::CONTENT_TYPE, "text/event-stream")
                    .body(Body::from_stream(stream))
                    .unwrap()
            }
            (Method::GET, "/dumpbox/api/redirect") => (
                StatusCode::TEMPORARY_REDIRECT,
                [(header::LOCATION, "https://attacker.example/steal")],
            )
                .into_response(),
            _ => StatusCode::NOT_FOUND.into_response(),
        }
    }

    #[test]
    fn remembered_server_round_trip_and_permissions() {
        let config = temp_root().join("connection.json");
        let path = Some(config.clone());
        write_remembered_server(&path, "http://127.0.0.1:3070/dumpbox");
        assert_eq!(
            read_remembered_server(&path).as_deref(),
            Some("http://127.0.0.1:3070/dumpbox")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&config).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "remembered server file must be 0600");
        }
        clear_remembered_server(&path);
        assert!(read_remembered_server(&path).is_none());
    }

    #[tokio::test]
    async fn remembered_server_survives_restart_without_restoring_auth() {
        let upstream = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let upstream_app = Router::new().fallback(any(mock_upstream));
        let upstream_server = tokio::spawn(async move {
            let _ = axum::serve(upstream, upstream_app).await;
        });
        let static_root = temp_root();
        let config = temp_root().join("connection.json");
        let gateway = Gateway::bind_with_config(&static_root, Some(config.clone()))
            .await
            .unwrap();
        let origin = gateway.origin.clone();
        let app = gateway.router();
        let cookie = gateway_cookie_for(&app, &origin).await;
        let server_url = format!("http://127.0.0.1:{upstream_port}/dumpbox");
        let connected = app
            .clone()
            .oneshot(
                local_request(
                    Method::POST,
                    "/dumpbox/api/native/connect",
                    &origin,
                    &cookie,
                    true,
                )
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    serde_json::json!({"serverUrl":server_url}).to_string(),
                ))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(connected.status(), StatusCode::OK);
        assert_eq!(
            read_remembered_server(&Some(config.clone())).as_deref(),
            Some(server_url.as_str())
        );

        // A fresh process has no in-memory connection, yet reports the URL.
        let restarted = Gateway::bind_with_config(&static_root, Some(config.clone()))
            .await
            .unwrap();
        let restarted_origin = restarted.origin.clone();
        let restarted_app = restarted.router();
        let restarted_cookie = gateway_cookie_for(&restarted_app, &restarted_origin).await;
        let state = restarted_app
            .oneshot(
                local_request(
                    Method::GET,
                    "/dumpbox/api/native/state",
                    &restarted_origin,
                    &restarted_cookie,
                    false,
                )
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        let state: serde_json::Value =
            serde_json::from_slice(&to_bytes(state.into_body(), 1024).await.unwrap()).unwrap();
        assert_eq!(
            state.pointer("/data/connected"),
            Some(&serde_json::Value::Bool(false))
        );
        assert_eq!(
            state.pointer("/data/authenticated"),
            Some(&serde_json::Value::Bool(false))
        );
        assert_eq!(
            state.pointer("/data/server"),
            Some(&serde_json::Value::String(server_url))
        );
        upstream_server.abort();
    }

    #[tokio::test]
    async fn sign_out_keeps_remembered_url_but_switch_server_clears_it() {
        let static_root = temp_root();
        let config = temp_root().join("connection.json");
        // credential_storage = false avoids depending on a live keyring here.
        let gateway = Gateway::bind_inner(&static_root, false, Some(config.clone()))
            .await
            .unwrap();
        let origin = gateway.origin.clone();
        let app = gateway.router();
        let cookie = gateway_cookie_for(&app, &origin).await;
        write_remembered_server(&Some(config.clone()), "https://server.example/dumpbox");
        let signed_out = app
            .clone()
            .oneshot(
                local_request(Method::POST, "/dumpbox/api/logout", &origin, &cookie, true)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(signed_out.status(), StatusCode::OK);
        assert!(read_remembered_server(&Some(config.clone())).is_some());
        let switched = app
            .oneshot(
                local_request(
                    Method::POST,
                    "/dumpbox/api/native/disconnect",
                    &origin,
                    &cookie,
                    true,
                )
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(switched.status(), StatusCode::OK);
        assert!(read_remembered_server(&Some(config)).is_none());
    }

    async fn gateway_cookie_for(app: &Router, origin: &str) -> String {
        let landing = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/dumpbox/")
                    .header(header::HOST, origin.trim_start_matches("http://"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        landing
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned()
    }

    #[tokio::test]
    async fn gateway_authenticates_and_streams_http_request_types_without_exposing_tokens() {
        let upstream = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let upstream_app = Router::new().fallback(any(mock_upstream));
        let upstream_server = tokio::spawn(async move {
            let _ = axum::serve(upstream, upstream_app).await;
        });
        let static_root = temp_root();
        let nested = static_root.join("nested");
        fs::create_dir_all(&nested).unwrap();
        let noncanonical_static_root = nested.join("..");
        let credential_storage = std::env::var_os("DUMPBOX_TEST_DISABLE_SECRET_SERVICE").is_none();
        let gateway =
            Gateway::bind_with_credential_storage(&noncanonical_static_root, credential_storage)
                .await
                .unwrap();
        let origin = gateway.origin.clone();
        let app = gateway.router();

        let page = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/dumpbox/")
                    .header(header::HOST, origin.trim_start_matches("http://"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(page
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .contains("HttpOnly"));
        assert!(page
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .unwrap()
            .to_str()
            .unwrap()
            .contains("connect-src 'self' ipc: http://ipc.localhost"));
        let cookie = page
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();
        let body = to_bytes(page.into_body(), 1024 * 1024).await.unwrap();
        assert!(String::from_utf8_lossy(&body).contains("native-runtime.js"));
        let marker = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/dumpbox/native-runtime.js")
                    .header(header::HOST, origin.trim_start_matches("http://"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(marker.status(), StatusCode::OK);
        assert!(
            String::from_utf8_lossy(&to_bytes(marker.into_body(), 1024).await.unwrap())
                .contains("window.__DUMPBOX_NATIVE__=true")
        );
        let deep_link = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/dumpbox/s/example-share-token")
                    .header(header::HOST, origin.trim_start_matches("http://"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            deep_link.status(),
            StatusCode::OK,
            "client-side share routes load the shared app shell"
        );
        assert!(String::from_utf8_lossy(
            &to_bytes(deep_link.into_body(), 1024 * 1024).await.unwrap()
        )
        .contains("native-runtime.js"));
        let wrong_host = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/dumpbox/")
                    .header(header::HOST, "attacker.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            wrong_host.status(),
            StatusCode::FORBIDDEN,
            "loopback assets reject non-local Host headers"
        );

        let unauthenticated = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/dumpbox/api/native/state")
                    .header(header::HOST, origin.trim_start_matches("http://"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            unauthenticated.status(),
            StatusCode::UNAUTHORIZED,
            "API access requires the unguessable per-launch cookie"
        );

        let denied = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/dumpbox/api/native/connect")
                    .header(header::HOST, origin.trim_start_matches("http://"))
                    .header(header::ORIGIN, "https://attacker.example")
                    .header(header::COOKIE, &cookie)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(format!(
                        "{{\"serverUrl\":\"http://127.0.0.1:{upstream_port}/dumpbox\"}}"
                    )))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            denied.status(),
            StatusCode::FORBIDDEN,
            "cross-origin local gateway mutation is rejected"
        );
        let connected = app
            .clone()
            .oneshot(
                local_request(
                    Method::POST,
                    "/dumpbox/api/native/connect",
                    &origin,
                    &cookie,
                    true,
                )
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(format!(
                    "{{\"serverUrl\":\"http://127.0.0.1:{upstream_port}/dumpbox\"}}"
                )))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            connected.status(),
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&to_bytes(connected.into_body(), 1024).await.unwrap())
        );

        let closed_port = {
            let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let port = socket.local_addr().unwrap().port();
            drop(socket);
            port
        };
        let unavailable = app
            .clone()
            .oneshot(
                local_request(
                    Method::POST,
                    "/dumpbox/api/native/connect",
                    &origin,
                    &cookie,
                    true,
                )
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(format!(
                    "{{\"serverUrl\":\"http://127.0.0.1:{closed_port}/dumpbox\"}}"
                )))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            unavailable.status(),
            StatusCode::BAD_GATEWAY,
            "unavailable servers return a safe, actionable connection failure"
        );

        let bad_login = app
            .clone()
            .oneshot(
                local_request(
                    Method::POST,
                    "/dumpbox/api/native/login",
                    &origin,
                    &cookie,
                    true,
                )
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{\"username\":\"bad\",\"password\":\"wrong\"}"))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_login.status(), StatusCode::UNAUTHORIZED);

        let logged_in = app
            .clone()
            .oneshot(
                local_request(
                    Method::POST,
                    "/dumpbox/api/native/login",
                    &origin,
                    &cookie,
                    true,
                )
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    "{\"username\":\"tester\",\"password\":\"not-logged\",\"deviceName\":\"test\"}",
                ))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(logged_in.status(), StatusCode::OK);
        let login_json = to_bytes(logged_in.into_body(), 1024).await.unwrap();
        assert!(
            !String::from_utf8_lossy(&login_json).contains("dbx_nat_"),
            "tokens never leave Rust memory"
        );

        // A second gateway instance represents a fresh native process after restart.
        let restarted = Gateway::bind_with_credential_storage(&static_root, credential_storage)
            .await
            .unwrap();
        let restarted_origin = restarted.origin.clone();
        let restarted_app = restarted.router();
        let landing = restarted_app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/dumpbox/")
                    .header(header::HOST, restarted_origin.trim_start_matches("http://"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let restarted_cookie = landing
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();
        let server_url = format!("http://127.0.0.1:{upstream_port}/dumpbox");
        let reconnect = restarted_app
            .clone()
            .oneshot(
                local_request(
                    Method::POST,
                    "/dumpbox/api/native/connect",
                    &restarted_origin,
                    &restarted_cookie,
                    true,
                )
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    serde_json::json!({"serverUrl":server_url}).to_string(),
                ))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(reconnect.status(), StatusCode::OK);
        let restored_state = restarted_app
            .clone()
            .oneshot(
                local_request(
                    Method::GET,
                    "/dumpbox/api/native/state",
                    &restarted_origin,
                    &restarted_cookie,
                    false,
                )
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        let restored_state: serde_json::Value =
            serde_json::from_slice(&to_bytes(restored_state.into_body(), 1024).await.unwrap())
                .unwrap();
        if credential_storage {
            assert_eq!(
                restored_state.pointer("/data/authenticated"),
                Some(&serde_json::Value::Bool(true))
            );
            assert_eq!(
                restored_state.pointer("/data/sessionPersisted"),
                Some(&serde_json::Value::Bool(true))
            );
            assert_eq!(
                restored_state.pointer("/data/user/username"),
                Some(&serde_json::Value::String("tester".to_owned()))
            );
        } else {
            assert_eq!(
                restored_state.pointer("/data/authenticated"),
                Some(&serde_json::Value::Bool(false))
            );
            assert_eq!(
                restored_state.pointer("/data/sessionPersisted"),
                Some(&serde_json::Value::Bool(false))
            );
        }
        let _ = restarted_app
            .oneshot(
                local_request(
                    Method::POST,
                    "/dumpbox/api/native/disconnect",
                    &restarted_origin,
                    &restarted_cookie,
                    true,
                )
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();

        let files = app
            .clone()
            .oneshot(
                local_request(
                    Method::GET,
                    "/dumpbox/api/files?trash=0",
                    &origin,
                    &cookie,
                    false,
                )
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            files.status(),
            StatusCode::OK,
            "JSON requests attach the native bearer token"
        );
        let not_modified = app
            .clone()
            .oneshot(
                local_request(
                    Method::GET,
                    "/dumpbox/api/files?trash=0",
                    &origin,
                    &cookie,
                    false,
                )
                .header(header::IF_NONE_MATCH, "\"files-v1\"")
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            not_modified.status(),
            StatusCode::NOT_MODIFIED,
            "HTTP 304 cache validation is not an unsafe redirect"
        );
        assert_eq!(
            not_modified.headers().get(header::ETAG).unwrap(),
            "\"files-v1\""
        );

        let large_path = static_root.join("large-download-test.bin");
        let mut large_output = tokio::fs::File::create(&large_path).await.unwrap();
        let mut progress_samples = 0usize;
        let downloaded = download_file_to(
            &gateway.state,
            11,
            &mut large_output,
            |_, _| progress_samples += 1,
            || false,
        )
        .await
        .unwrap();
        large_output.sync_all().await.unwrap();
        drop(large_output);
        assert_eq!(downloaded, 32 * 1024 * 1024);
        assert!(progress_samples > 1, "stream reports download progress");
        let mut downloaded_file = tokio::fs::File::open(&large_path).await.unwrap();
        let mut actual_hasher = Sha256::new();
        let mut read_buffer = vec![0u8; 64 * 1024];
        let mut read_bytes = 0u64;
        loop {
            let count = downloaded_file.read(&mut read_buffer).await.unwrap();
            if count == 0 {
                break;
            }
            assert!(read_buffer[..count].iter().all(|byte| *byte == b'x'));
            read_bytes += count as u64;
            actual_hasher.update(&read_buffer[..count]);
        }
        assert_eq!(read_bytes, 32 * 1024 * 1024);
        let mut expected_hash = Sha256::new();
        for _ in 0..512 {
            expected_hash.update(vec![b'x'; 64 * 1024]);
        }
        assert_eq!(actual_hasher.finalize()[..], expected_hash.finalize()[..]);

        let range = app
            .clone()
            .oneshot(
                local_request(
                    Method::GET,
                    "/dumpbox/api/files/9/preview",
                    &origin,
                    &cookie,
                    false,
                )
                .header(header::RANGE, "bytes=0-3")
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(range.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            range.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 0-3/10"
        );
        assert_eq!(
            &to_bytes(range.into_body(), 1024).await.unwrap()[..],
            b"0123"
        );

        let svg = app
            .clone()
            .oneshot(
                local_request(
                    Method::GET,
                    "/dumpbox/api/files/10/preview",
                    &origin,
                    &cookie,
                    false,
                )
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        assert!(svg.headers().contains_key(header::CONTENT_SECURITY_POLICY));
        assert_eq!(
            svg.headers().get(header::X_CONTENT_TYPE_OPTIONS).unwrap(),
            "nosniff"
        );

        let multipart = b"--dumpbox-boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"stream.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n";
        let chunks = std::iter::once(Ok::<Bytes, std::io::Error>(Bytes::from_static(multipart)))
            .chain(
                (0..128).map(|_| Ok::<Bytes, std::io::Error>(Bytes::from(vec![b'x'; 64 * 1024]))),
            )
            .chain(std::iter::once(Ok::<Bytes, std::io::Error>(
                Bytes::from_static(b"\r\n--dumpbox-boundary--\r\n"),
            )));
        let upload = app
            .clone()
            .oneshot(
                local_request(Method::POST, "/dumpbox/api/upload", &origin, &cookie, true)
                    .header(
                        header::CONTENT_TYPE,
                        "multipart/form-data; boundary=dumpbox-boundary",
                    )
                    .body(Body::from_stream(stream::iter(chunks)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(upload.status(), StatusCode::OK);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(
                &to_bytes(upload.into_body(), 1024).await.unwrap()
            )
            .unwrap()["receivedBytes"],
            8 * 1024 * 1024 + multipart.len() + b"\r\n--dumpbox-boundary--\r\n".len()
        );

        let events = app
            .clone()
            .oneshot(
                local_request(Method::GET, "/dumpbox/api/events", &origin, &cookie, false)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            events.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/event-stream"
        );
        assert!(
            String::from_utf8_lossy(&to_bytes(events.into_body(), 1024).await.unwrap())
                .contains("event: change")
        );

        let redirect = app
            .clone()
            .oneshot(
                local_request(
                    Method::GET,
                    "/dumpbox/api/redirect",
                    &origin,
                    &cookie,
                    false,
                )
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            redirect.status(),
            StatusCode::BAD_GATEWAY,
            "upstream redirects are blocked before they can escape the configured origin"
        );

        let offline_login = app
            .clone()
            .oneshot(
                local_request(
                    Method::POST,
                    "/dumpbox/api/native/login",
                    &origin,
                    &cookie,
                    true,
                )
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    "{\"username\":\"offline\",\"password\":\"test\"}",
                ))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(offline_login.status(), StatusCode::OK);
        let offline_state = app
            .clone()
            .oneshot(
                local_request(
                    Method::GET,
                    "/dumpbox/api/native/state",
                    &origin,
                    &cookie,
                    false,
                )
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        let offline_state: serde_json::Value =
            serde_json::from_slice(&to_bytes(offline_state.into_body(), 1024).await.unwrap())
                .unwrap();
        assert_eq!(
            offline_state.pointer("/data/authenticated"),
            Some(&serde_json::Value::Bool(true)),
            "temporary refresh failure keeps the existing session available for recovery"
        );

        let _ = app
            .clone()
            .oneshot(
                local_request(
                    Method::POST,
                    "/dumpbox/api/native/disconnect",
                    &origin,
                    &cookie,
                    true,
                )
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        upstream_server.abort();
        let _ = fs::remove_dir_all(static_root);
    }

    #[tokio::test]
    async fn server_address_validation_rejects_public_http_and_unsafe_url_parts() {
        for address in [
            "ftp://127.0.0.1",
            "http://8.8.8.8",
            "https://user:pass@127.0.0.1",
            "https://127.0.0.1/?q=1",
            "https://127.0.0.1/#fragment",
        ] {
            assert!(prepare_server(address).await.is_err(), "{address}");
        }
        assert!(prepare_server("http://[::1]:443").await.is_ok());
        assert!(prepare_server("https://127.0.0.1:443/dumpbox")
            .await
            .is_ok());
    }

    #[test]
    fn loopback_cookie_check_is_constant_time_compatible_and_exact() {
        let mut secret = [7u8; 32];
        let expected = gateway_cookie(&secret);
        assert!(constant_time_equal(
            expected.as_bytes(),
            expected.as_bytes()
        ));
        let mut changed = expected.as_bytes().to_vec();
        changed[0] ^= 1;
        assert!(!constant_time_equal(expected.as_bytes(), &changed));
        secret[0] = 8;
        assert_ne!(gateway_cookie(&secret), expected);
    }
    #[test]
    fn private_address_policy_includes_lan_tailscale_and_ipv6() {
        for ip in [
            "127.0.0.1",
            "192.168.1.2",
            "10.2.3.4",
            "100.96.1.2",
            "::1",
            "fd00::4",
            "fe80::2",
        ] {
            assert!(private_ip(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "8.8.8.8",
            "1.1.1.1",
            "192.0.1.3",
            "192.0.2.1",
            "0.0.0.0",
            "::",
            "2001:4860:4860::8888",
        ] {
            assert!(!private_ip(ip.parse().unwrap()), "{ip}");
        }
    }
}
