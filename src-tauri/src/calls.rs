//! 최근 HTTP 호출: 요청(입력)과 응답(결과)을 기록하고, 같은 내용으로 다시 보낸다.
//!
//! 기록 방법(`Tap`): 서버는 모든 주소(0.0.0.0, ::)로 자기 포트를 열고, 대시보드는 같은 포트를
//! localhost 주소(127.0.0.1, ::1)로만 연다. Windows는 더 정확히 맞는 쪽에 연결을 주므로 localhost로 온
//! 요청이 대시보드로 오고, 대시보드는 127.0.0.2로 서버에 그대로 넘긴다. 서버의 포트는 바뀌지 않고, 다른 PC에서
//! 온 요청은 서버로 바로 가며, 대시보드가 포트를 놓으면 그 순간부터 서버가 직접 받는다.
//! Java는 포트를 독점해 열기 때문에 실행할 때 옵션으로 풀어 둔다(`launch::SHARE_PORT_OPT`).
//!
//! 지나가는 바이트는 바꾸지 않고 복사본만 읽는다. HTTP로 읽을 수 없는 연결(https, WebSocket 등)은
//! 기록만 그만두고 계속 넘긴다.
//!
//! 기록에는 로그인 정보(Cookie, Authorization)와 본문이 들어 있어 메모리에만 두고 파일로 남기지 않는다.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use encoding_rs::{EUC_KR, Encoding};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::logs::now_millis;

/// 서비스마다 이만큼만 보관한다 (오래된 것부터 버린다).
pub const MAX_CALLS: usize = 100;
/// 본문은 이 크기까지만 보관한다. 넘는 부분은 크기만 센다.
const MAX_BODY: usize = 256 * 1024;
/// 서비스마다 본문을 모두 합쳐 이만큼만 보관한다.
const MAX_BYTES: usize = 24 * 1024 * 1024;
/// 헤더가 이보다 길면 HTTP가 아닌 것으로 보고 기록을 그만둔다.
const MAX_HEAD: usize = 64 * 1024;
/// 압축을 푼 본문을 화면에 보여 줄 최대 크기
const MAX_DECODED: u64 = 1024 * 1024;
/// 다시 호출할 때 응답을 기다리는 시간
const SEND_TIMEOUT: Duration = Duration::from_secs(60);
/// 같은 주소가 로그에 연달아 찍히면 한 번의 호출로 본다.
const LOG_DEDUPE_MS: u64 = 1000;
/// 끝난 호출의 주소가 이 안에 로그에 찍히면 그 호출의 로그로 본다.
const LOG_AFTER_MS: u64 = 1500;
/// 서버가 모든 주소로 연 포트에, 대시보드가 받는 127.0.0.1을 거치지 않고 붙는 주소
const SERVER_SIDE: Ipv4Addr = Ipv4Addr::new(127, 0, 0, 2);
/// 대시보드가 보내는 준비 확인 요청 (기록하지 않는다)
pub const PROBE_AGENT: &str = "ServicesDashboard";

/// 가장 최근 호출에서 가져다 쓰는 로그인 정보 헤더
const AUTH_HEADERS: [&str; 4] = ["cookie", "authorization", "x-xsrf-token", "x-csrf-token"];
/// 다시 보낼 때 새로 정하는 헤더
const DROP_ON_SEND: [&str; 12] = [
    "connection",
    "content-length",
    "transfer-encoding",
    "accept-encoding",
    "expect",
    "keep-alive",
    "proxy-connection",
    "te",
    "trailer",
    "upgrade",
    "if-none-match",
    "if-modified-since",
];

pub type Headers = Vec<(String, String)>;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CallSource {
    /// 지나가는 요청을 기록함 (입력·결과 있음)
    Captured,
    /// 콘솔 로그에 찍힌 주소 (입력·결과 없음)
    Log,
    /// 대시보드에서 다시 호출함 (입력·결과 있음)
    Replay,
}

#[derive(Debug, Clone, Default)]
struct Body {
    bytes: Vec<u8>,
    total: u64,
}

impl Body {
    fn push(&mut self, data: &[u8]) {
        self.total += data.len() as u64;
        let room = MAX_BODY.saturating_sub(self.bytes.len());
        self.bytes.extend_from_slice(&data[..data.len().min(room)]);
    }
    fn truncated(&self) -> bool {
        self.total > self.bytes.len() as u64
    }
}

#[derive(Debug, Clone)]
pub struct Call {
    id: u64,
    at: u64,
    source: CallSource,
    method: Option<String>,
    /// `/api/users?page=1`
    target: String,
    port: u16,
    req_headers: Headers,
    req_body: Body,
    status: Option<u16>,
    res_headers: Headers,
    res_body: Body,
    duration_ms: Option<u64>,
    error: Option<String>,
}

/// 목록 한 줄
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallSummary {
    pub id: u64,
    pub at: u64,
    pub source: CallSource,
    pub method: Option<String>,
    pub target: String,
    pub port: u16,
    pub status: Option<u16>,
    pub duration_ms: Option<u64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BodyView {
    /// 글자로 보여 줄 수 있으면 그 내용
    pub text: Option<String>,
    /// 전송된 크기(바이트)
    pub size: u64,
    /// 커서 앞부분만 보관함
    pub truncated: bool,
}

/// 호출 하나의 입력과 결과
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallDetail {
    #[serde(flatten)]
    pub summary: CallSummary,
    pub req_headers: Headers,
    pub req_body: BodyView,
    pub res_headers: Headers,
    pub res_body: BodyView,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallList {
    /// 최근 호출이 앞
    pub calls: Vec<CallSummary>,
    /// 지금 입력·결과를 기록하고 있는 포트
    pub capturing: Vec<u16>,
    /// 기록하려 했지만 하지 못하는 이유
    pub blocked: Option<Blocked>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Blocked {
    pub message: String,
    /// 서비스를 재시작하면 기록할 수 있는지
    pub restart: bool,
}

/// 다시 호출할 내용
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendRequest {
    /// 바탕이 되는 호출. 본문을 고치지 않았으면 여기 기록된 바이트를 그대로 보낸다.
    #[serde(default)]
    pub from: Option<u64>,
    pub port: u16,
    pub method: String,
    pub target: String,
    #[serde(default)]
    pub headers: Headers,
    /// 고친 본문. 없으면 원래 본문
    #[serde(default)]
    pub body: Option<String>,
    /// 가장 최근에 기록한 호출의 로그인 정보로 바꿔 보낸다
    #[serde(default)]
    pub fresh_auth: bool,
}

fn header<'a>(headers: &'a Headers, name: &str) -> Option<&'a str> {
    headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
}

fn path_of(target: &str) -> &str {
    target.split('?').next().unwrap_or(target)
}

impl Call {
    fn bytes(&self) -> usize {
        self.req_body.bytes.len() + self.res_body.bytes.len()
    }

    fn summary(&self) -> CallSummary {
        CallSummary {
            id: self.id,
            at: self.at,
            source: self.source,
            method: self.method.clone(),
            target: self.target.clone(),
            port: self.port,
            status: self.status,
            duration_ms: self.duration_ms,
            error: self.error.clone(),
        }
    }

    fn detail(&self) -> CallDetail {
        CallDetail {
            summary: self.summary(),
            req_headers: self.req_headers.clone(),
            req_body: view_body(&self.req_body, &self.req_headers),
            res_headers: self.res_headers.clone(),
            res_body: view_body(&self.res_body, &self.res_headers),
        }
    }

    /// 목록에 남길 호출인지: 정적 파일, CORS 사전 요청, 대시보드의 준비 확인은 뺀다.
    fn worth_keeping(&self) -> bool {
        let method = self.method.as_deref().unwrap_or("GET");
        if method == "OPTIONS" || header(&self.req_headers, "user-agent") == Some(PROBE_AGENT) {
            return false;
        }
        if method != "GET" && method != "HEAD" {
            return true;
        }
        if is_static_path(&self.target) {
            return false;
        }
        let ct = header(&self.res_headers, "content-type").unwrap_or("").to_ascii_lowercase();
        !(ct.starts_with("text/css") || ct.contains("javascript") || ["image/", "font/", "audio/", "video/"].iter().any(|p| ct.starts_with(p)))
    }
}

fn is_static_path(target: &str) -> bool {
    const EXT: [&str; 18] = [
        "js", "mjs", "css", "map", "png", "jpg", "jpeg", "gif", "svg", "ico", "webp", "avif", "woff", "woff2", "ttf", "otf", "eot", "mp4",
    ];
    let path = target.split(['?', '#']).next().unwrap_or(target);
    let file = path.rsplit('/').next().unwrap_or(path);
    file.rsplit_once('.').is_some_and(|(_, ext)| EXT.contains(&ext.to_ascii_lowercase().as_str()))
}

fn charset_of(headers: &Headers) -> Option<&'static Encoding> {
    let ct = header(headers, "content-type")?.to_ascii_lowercase();
    let label = ct.split("charset=").nth(1)?.trim_matches(['"', '\'', ' ']);
    Encoding::for_label(label.split([';', ' ', '"']).next()?.as_bytes())
}

fn view_body(body: &Body, headers: &Headers) -> BodyView {
    let decoded;
    let bytes: &[u8] = match header(headers, "content-encoding").map(|e| e.trim().to_ascii_lowercase()).as_deref() {
        None | Some("" | "identity") => &body.bytes,
        Some(enc @ ("gzip" | "x-gzip" | "deflate")) => {
            let mut out = Vec::new();
            // 앞부분만 보관했으면 풀리는 데까지만 보여 준다
            let _ = if enc == "deflate" {
                flate2::read::ZlibDecoder::new(&body.bytes[..]).take(MAX_DECODED).read_to_end(&mut out)
            } else {
                flate2::read::GzDecoder::new(&body.bytes[..]).take(MAX_DECODED).read_to_end(&mut out)
            };
            decoded = out;
            &decoded
        }
        // br 등은 풀지 않는다
        Some(_) => return BodyView { text: None, size: body.total, truncated: body.truncated() },
    };
    BodyView { text: body_text(bytes, charset_of(headers)), size: body.total, truncated: body.truncated() }
}

/// 글자면 그 내용, 이미지·압축 파일 같은 이진 데이터면 None
fn body_text(bytes: &[u8], charset: Option<&'static Encoding>) -> Option<String> {
    if bytes.contains(&0) {
        return None;
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => return Some(s.to_string()),
        // 앞부분만 보관해 마지막 글자가 잘린 경우
        Err(e) if e.error_len().is_none() && e.valid_up_to() + 4 > bytes.len() => {
            return Some(String::from_utf8_lossy(&bytes[..e.valid_up_to()]).into_owned());
        }
        Err(_) => {}
    }
    let (text, bad) = charset.unwrap_or(EUC_KR).decode_without_bom_handling(bytes);
    (!bad).then(|| text.into_owned())
}

// ---------------------------------------------------------------- HTTP/1.x 읽기

/// 본문이 어디서 끝나는지
#[derive(Debug, Clone, Copy, PartialEq)]
enum Framing {
    Length(u64),
    Chunked,
    UntilClose,
    /// 100 Continue 등: 본문 없이 바로 다음 응답이 온다 (메시지가 끝난 것이 아님)
    Interim,
    /// 더 읽지 않는다 (WebSocket 전환, 해석할 수 없는 내용)
    Stop,
}

trait Events {
    fn head(&mut self, head: &[u8]) -> Framing;
    fn body(&mut self, data: &[u8]);
    fn end(&mut self);
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Stage {
    Head,
    Length(u64),
    ChunkSize,
    ChunkData(u64),
    ChunkEnd,
    Trailer,
    UntilClose,
    Off,
}

/// 조각조각 들어오는 바이트를 메시지 단위로 나눈다.
struct Reader {
    stage: Stage,
    buf: Vec<u8>,
}

impl Reader {
    fn new() -> Self {
        Reader { stage: Stage::Head, buf: Vec::new() }
    }

    /// 한 줄(LF까지)을 모은다. 다 모였으면 줄 끝을 뗀 내용을 돌려준다.
    fn line<'a>(&mut self, data: &mut &'a [u8]) -> Option<Vec<u8>> {
        let bytes: &'a [u8] = data;
        match bytes.iter().position(|&b| b == b'\n') {
            Some(i) => {
                self.buf.extend_from_slice(&bytes[..i]);
                *data = &bytes[i + 1..];
                if self.buf.last() == Some(&b'\r') {
                    self.buf.pop();
                }
                Some(std::mem::take(&mut self.buf))
            }
            None => {
                self.buf.extend_from_slice(bytes);
                *data = &[];
                if self.buf.len() > MAX_HEAD {
                    self.stage = Stage::Off;
                }
                None
            }
        }
    }

    fn feed(&mut self, mut data: &[u8], ev: &mut dyn Events) {
        while !data.is_empty() {
            match self.stage {
                Stage::Off => return,
                Stage::Head => {
                    // 메시지 사이의 빈 줄은 건너뛴다 (RFC 9112 2.2)
                    if self.buf.is_empty() && (data[0] == b'\r' || data[0] == b'\n') {
                        data = &data[1..];
                        continue;
                    }
                    let from = self.buf.len().saturating_sub(3);
                    self.buf.extend_from_slice(data);
                    let Some(end) = head_end(&self.buf, from) else {
                        if self.buf.len() > MAX_HEAD {
                            self.stage = Stage::Off;
                        }
                        return;
                    };
                    // 헤더 뒤에 이어 온 바이트는 본문으로 넘긴다
                    let rest = self.buf.len() - end;
                    data = &data[data.len() - rest..];
                    let head = std::mem::take(&mut self.buf);
                    self.stage = match ev.head(&head[..end]) {
                        Framing::Length(0) => {
                            ev.end();
                            Stage::Head
                        }
                        Framing::Length(n) => Stage::Length(n),
                        Framing::Chunked => Stage::ChunkSize,
                        Framing::UntilClose => Stage::UntilClose,
                        Framing::Interim => Stage::Head,
                        Framing::Stop => Stage::Off,
                    };
                }
                Stage::Length(left) => {
                    let n = (left.min(data.len() as u64)) as usize;
                    ev.body(&data[..n]);
                    data = &data[n..];
                    let left = left - n as u64;
                    self.stage = if left == 0 {
                        ev.end();
                        Stage::Head
                    } else {
                        Stage::Length(left)
                    };
                }
                Stage::UntilClose => {
                    ev.body(data);
                    return;
                }
                Stage::ChunkSize => {
                    let Some(line) = self.line(&mut data) else { continue };
                    let text = String::from_utf8_lossy(&line);
                    self.stage = match u64::from_str_radix(text.split(';').next().unwrap_or("").trim(), 16) {
                        Ok(0) => Stage::Trailer,
                        Ok(n) => Stage::ChunkData(n),
                        Err(_) => Stage::Off,
                    };
                }
                Stage::ChunkData(left) => {
                    let n = (left.min(data.len() as u64)) as usize;
                    ev.body(&data[..n]);
                    data = &data[n..];
                    let left = left - n as u64;
                    self.stage = if left == 0 { Stage::ChunkEnd } else { Stage::ChunkData(left) };
                }
                Stage::ChunkEnd => {
                    if self.line(&mut data).is_some() {
                        self.stage = Stage::ChunkSize;
                    }
                }
                Stage::Trailer => {
                    if self.line(&mut data).is_some_and(|l| l.is_empty()) {
                        ev.end();
                        self.stage = Stage::Head;
                    }
                }
            }
        }
    }
}

/// 빈 줄(헤더 끝) 바로 다음 위치
fn head_end(buf: &[u8], from: usize) -> Option<usize> {
    let mut i = from;
    while let Some(p) = buf[i..].iter().position(|&b| b == b'\n') {
        let at = i + p;
        match buf.get(at + 1) {
            Some(b'\n') => return Some(at + 2),
            Some(b'\r') if buf.get(at + 2) == Some(&b'\n') => return Some(at + 3),
            _ => i = at + 1,
        }
    }
    None
}

/// 첫 줄과 헤더 목록
fn parse_head(head: &[u8]) -> (String, Headers) {
    let text = match std::str::from_utf8(head) {
        Ok(s) => s.to_string(),
        Err(_) => EUC_KR.decode_without_bom_handling(head).0.into_owned(),
    };
    let mut lines = text.lines();
    let first = lines.next().unwrap_or("").to_string();
    let headers = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .filter(|(k, _)| !k.is_empty())
        .collect();
    (first, headers)
}

fn framing_of(headers: &Headers) -> Option<Framing> {
    if header(headers, "transfer-encoding").is_some_and(|v| v.to_ascii_lowercase().contains("chunked")) {
        return Some(Framing::Chunked);
    }
    header(headers, "content-length").map(|v| v.trim().parse().map_or(Framing::Stop, Framing::Length))
}

struct Open {
    call: Call,
    started: Instant,
    answered: bool,
}

/// 연결 하나에서 오가는 요청과 응답을 짝지어 `Call`로 만든다.
struct Exchange {
    port: u16,
    source: CallSource,
    /// 응답을 기다리는 요청 (보낸 순서)
    open: VecDeque<Open>,
    done: Vec<Call>,
    /// WebSocket 전환 등으로 더 읽지 않음
    off: bool,
}

struct Conn {
    ex: Exchange,
    req: Reader,
    res: Reader,
}

struct ReqEvents<'a>(&'a mut Exchange);
struct ResEvents<'a>(&'a mut Exchange);

impl Events for ReqEvents<'_> {
    fn head(&mut self, head: &[u8]) -> Framing {
        let (first, req_headers) = parse_head(head);
        let mut parts = first.split(' ');
        let (method, target, version) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        // HTTP/2(PRI *)와 HTTP가 아닌 내용은 읽지 않는다
        if !version.starts_with("HTTP/1.") || !is_token(method) || target.is_empty() || method == "CONNECT" {
            self.0.off = true;
            return Framing::Stop;
        }
        // 절대 주소로 온 요청(프록시 방식)은 경로만 남긴다
        let target = match target.split_once("://") {
            Some((_, rest)) if !target.starts_with('/') => rest.find('/').map_or("/", |i| &rest[i..]),
            _ => target,
        };
        let framing = framing_of(&req_headers).unwrap_or(Framing::Length(0));
        self.0.open.push_back(Open {
            call: Call {
                id: 0,
                at: now_millis(),
                source: self.0.source,
                method: Some(method.to_string()),
                target: target.to_string(),
                port: self.0.port,
                req_headers,
                req_body: Body::default(),
                status: None,
                res_headers: Vec::new(),
                res_body: Body::default(),
                duration_ms: None,
                error: None,
            },
            started: Instant::now(),
            answered: false,
        });
        framing
    }
    fn body(&mut self, data: &[u8]) {
        if let Some(o) = self.0.open.back_mut() {
            o.call.req_body.push(data);
        }
    }
    fn end(&mut self) {}
}

impl Events for ResEvents<'_> {
    fn head(&mut self, head: &[u8]) -> Framing {
        let (first, headers) = parse_head(head);
        let status = first.split(' ').nth(1).and_then(|c| c.parse::<u16>().ok());
        let (Some(status), Some(open)) = (status.filter(|_| first.starts_with("HTTP/1.")), self.0.open.front_mut()) else {
            self.0.off = true;
            return Framing::Stop;
        };
        if (100..200).contains(&status) && status != 101 {
            return Framing::Interim;
        }
        open.answered = true;
        open.call.status = Some(status);
        let no_body = open.call.method.as_deref() == Some("HEAD") || status == 204 || status == 304;
        let framing = if no_body { Framing::Length(0) } else { framing_of(&headers).unwrap_or(Framing::UntilClose) };
        open.call.res_headers = headers;
        if status == 101 {
            self.finish();
            self.0.off = true;
            return Framing::Stop;
        }
        framing
    }
    fn body(&mut self, data: &[u8]) {
        if let Some(o) = self.0.open.front_mut() {
            o.call.res_body.push(data);
        }
    }
    fn end(&mut self) {
        self.finish();
    }
}

impl ResEvents<'_> {
    fn finish(&mut self) {
        if let Some(mut o) = self.0.open.pop_front() {
            o.call.duration_ms = Some(o.started.elapsed().as_millis() as u64);
            self.0.done.push(o.call);
        }
    }
}

impl Conn {
    fn new(port: u16, source: CallSource) -> Self {
        Conn {
            ex: Exchange { port, source, open: VecDeque::new(), done: Vec::new(), off: false },
            req: Reader::new(),
            res: Reader::new(),
        }
    }

    fn request(&mut self, data: &[u8]) {
        if !self.ex.off {
            self.req.feed(data, &mut ReqEvents(&mut self.ex));
        }
    }

    fn response(&mut self, data: &[u8]) {
        if !self.ex.off {
            self.res.feed(data, &mut ResEvents(&mut self.ex));
        }
    }

    fn take(&mut self) -> Vec<Call> {
        std::mem::take(&mut self.ex.done)
    }

    /// 연결이 끝났다: 닫힐 때까지가 본문인 응답은 여기서 끝나고, 나머지는 응답을 못 받은 것이다.
    fn close(&mut self) -> Vec<Call> {
        if !self.ex.off {
            let until_close = self.res.stage == Stage::UntilClose;
            for (i, mut o) in std::mem::take(&mut self.ex.open).into_iter().enumerate() {
                o.call.duration_ms = Some(o.started.elapsed().as_millis() as u64);
                if !(i == 0 && until_close) {
                    o.call.error =
                        Some(if o.answered { "응답을 받는 중에 연결이 끊어졌습니다." } else { "응답 없이 연결이 끊어졌습니다." }.to_string());
                }
                self.ex.done.push(o.call);
            }
            self.ex.off = true;
        }
        self.take()
    }
}

// ---------------------------------------------------------------- 기록하며 넘기기

type CallSink = Arc<dyn Fn(Call) + Send + Sync>;
type Sockets = Arc<Mutex<HashMap<u64, [TcpStream; 2]>>>;

/// `Tap`이 같은 포트를 열고 있을 때 서버에 바로 붙는 주소
pub fn server_behind(port: u16) -> SocketAddr {
    (SERVER_SIDE, port).into()
}

/// localhost로 들어온 연결을 서버로 넘기며 기록한다. 버리면(drop) 열린 연결까지 끊고 멈춘다.
pub struct Tap {
    stop: Arc<AtomicBool>,
    muted: Arc<AtomicBool>,
    addrs: Vec<SocketAddr>,
    accepting: Vec<JoinHandle<()>>,
    sockets: Sockets,
}

impl Tap {
    /// `port`를 localhost(127.0.0.1과 ::1)로만 열어 `server`로 넘긴다. 서버가 포트를 독점하고 있으면 실패한다.
    pub fn open(port: u16, server: SocketAddr, sink: CallSink) -> std::io::Result<Tap> {
        let v4 = TcpListener::bind((Ipv4Addr::LOCALHOST, port))?;
        // IPv6를 끈 PC도 있으므로 실패해도 계속한다
        let v6 = TcpListener::bind((Ipv6Addr::LOCALHOST, port)).ok();
        let muted: Arc<AtomicBool> = Arc::default();
        let sink: CallSink = {
            let muted = muted.clone();
            Arc::new(move |c| {
                if !muted.load(Ordering::SeqCst) {
                    sink(c)
                }
            })
        };
        let mut tap = Tap { stop: Arc::default(), muted, addrs: Vec::new(), accepting: Vec::new(), sockets: Arc::default() };
        for listener in std::iter::once(v4).chain(v6) {
            tap.addrs.push(listener.local_addr()?);
            let (stop, muted, sockets, sink) = (tap.stop.clone(), tap.muted.clone(), tap.sockets.clone(), sink.clone());
            tap.accepting.push(thread::Builder::new().name(format!("tap-{port}")).spawn(move || {
                for client in listener.incoming() {
                    if stop.load(Ordering::SeqCst) {
                        // 기록만 끄는 것이면, 그 순간에 들어와 있던 연결까지 넘기고 놓는다
                        if muted.load(Ordering::SeqCst) {
                            let _ = listener.set_nonblocking(true);
                            for client in client.into_iter().chain(listener.incoming().map_while(Result::ok)) {
                                let _ = client.set_nonblocking(false);
                                relay(client, server, &sockets, &sink);
                            }
                        }
                        return;
                    }
                    match client {
                        Ok(client) => relay(client, server, &sockets, &sink),
                        Err(_) => thread::sleep(Duration::from_millis(20)),
                    }
                }
            })?);
        }
        Ok(tap)
    }

    /// 새 연결을 받지 않고 기록도 그만두지만, 이미 열린 연결은 끝날 때까지 넘긴다.
    pub fn detach(self) {
        self.muted.store(true, Ordering::SeqCst);
    }
}

impl Drop for Tap {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // accept에서 기다리는 스레드를 깨운다
        for a in &self.addrs {
            let _ = TcpStream::connect_timeout(a, Duration::from_millis(300));
        }
        for t in self.accepting.drain(..) {
            let _ = t.join();
        }
        if self.muted.load(Ordering::SeqCst) {
            return;
        }
        for pair in self.sockets.lock().unwrap().values() {
            for s in pair {
                let _ = s.shutdown(Shutdown::Both);
            }
        }
    }
}

fn relay(client: TcpStream, server: SocketAddr, sockets: &Sockets, sink: &CallSink) {
    let port = server.port();
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let (sockets, sink) = (sockets.clone(), sink.clone());
    let _ = thread::Builder::new().name(format!("relay-{port}")).spawn(move || {
        // 서버에 붙지 못하면 연결을 그대로 닫는다 (서버가 죽은 것과 같은 모습)
        let Ok(server) = TcpStream::connect_timeout(&server, Duration::from_secs(3)) else { return };
        let _ = client.set_nodelay(true);
        let _ = server.set_nodelay(true);
        let (Ok(client2), Ok(server2), Ok(c3), Ok(s3)) = (client.try_clone(), server.try_clone(), client.try_clone(), server.try_clone())
        else {
            return;
        };
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        sockets.lock().unwrap().insert(id, [c3, s3]);
        let conn = Arc::new(Mutex::new(Conn::new(port, CallSource::Captured)));
        let up = {
            let conn = conn.clone();
            thread::Builder::new()
                .name(format!("relay-up-{port}"))
                .spawn(move || pump(client2, server2, |data| conn.lock().unwrap().request(data)))
        };
        pump(server, client, |data| {
            let done = {
                let mut c = conn.lock().unwrap();
                c.response(data);
                c.take()
            };
            done.into_iter().for_each(|c| sink(c));
        });
        conn.lock().unwrap().close().into_iter().for_each(|c| sink(c));
        if let Ok(up) = up {
            let _ = up.join();
        }
        sockets.lock().unwrap().remove(&id);
    });
}

/// 한 방향으로 넘긴다. 넘기기 전에 복사본을 `see`에 보여 준다.
fn pump(mut from: TcpStream, mut to: TcpStream, mut see: impl FnMut(&[u8])) {
    let mut buf = [0u8; 16 * 1024];
    loop {
        match from.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                see(&buf[..n]);
                if to.write_all(&buf[..n]).is_err() {
                    break;
                }
            }
        }
    }
    let _ = to.shutdown(Shutdown::Write);
}

// ---------------------------------------------------------------- 보관과 다시 호출

#[derive(Default)]
struct HubInner {
    calls: HashMap<String, VecDeque<Call>>,
    /// 기록 중인 서비스와 포트
    capturing: HashMap<String, Vec<u16>>,
    blocked: HashMap<String, Blocked>,
    dirty: HashSet<String>,
}

#[derive(Default)]
pub struct CallHub {
    inner: Mutex<HubInner>,
    next: AtomicU64,
}

/// `GET http://localhost:8080/x`처럼 주소 바로 앞에 찍힌 메서드
static LOG_METHOD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\b(GET|POST|PUT|PATCH|DELETE)\b[\s'":\[\]()=-]*$"#).unwrap());

/// 로그 한 줄에서 주소 앞에 찍힌 메서드를 찾는다.
pub fn method_in_log(line: &str, target: &str) -> Option<String> {
    let at = line.find(target)?;
    let before = &line[..at];
    let before = &before[..before.rfind("http").unwrap_or(before.len())];
    LOG_METHOD.captures(before).map(|c| c[1].to_string())
}

impl CallHub {
    fn add(&self, id: &str, mut call: Call) -> u64 {
        call.id = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        let call_id = call.id;
        let mut inner = self.inner.lock().unwrap();
        let list = inner.calls.entry(id.to_string()).or_default();
        if call.source != CallSource::Log {
            // 이 호출을 처리하며 로그에 찍힌 주소는 입력·결과가 있는 이 기록으로 바꾼다
            list.retain(|c| !(c.source == CallSource::Log && c.at >= call.at && path_of(&c.target) == path_of(&call.target)));
        }
        list.push_back(call);
        let mut bytes: usize = list.iter().map(Call::bytes).sum();
        while list.len() > MAX_CALLS || (bytes > MAX_BYTES && list.len() > 1) {
            bytes -= list.pop_front().map_or(0, |c| c.bytes());
        }
        inner.dirty.insert(id.to_string());
        call_id
    }

    /// 지나가는 요청을 기록했을 때
    pub fn captured(&self, id: &str, call: Call) {
        if call.worth_keeping() {
            self.add(id, call);
        }
    }

    /// 콘솔 로그에 찍힌 주소. 기록한 호출의 로그면 넣지 않는다. 기록 중이어도 localhost를 거치지 않은
    /// 요청(다른 PC, PC 주소로 넘기는 프록시)은 로그로만 알 수 있다.
    pub fn logged(&self, id: &str, method: Option<String>, port: u16, target: &str) {
        let at = now_millis();
        {
            let inner = self.inner.lock().unwrap();
            if is_static_path(target) {
                return;
            }
            let same = |c: &Call| match c.source {
                CallSource::Log => c.target == target && c.port == port && at.saturating_sub(c.at) < LOG_DEDUPE_MS,
                _ => path_of(&c.target) == path_of(target) && at <= c.at + c.duration_ms.unwrap_or(0) + LOG_AFTER_MS,
            };
            if inner.calls.get(id).is_some_and(|l| l.iter().rev().take(30).any(same)) {
                return;
            }
        }
        self.add(
            id,
            Call {
                id: 0,
                at,
                source: CallSource::Log,
                method,
                target: target.to_string(),
                port,
                req_headers: Vec::new(),
                req_body: Body::default(),
                status: None,
                res_headers: Vec::new(),
                res_body: Body::default(),
                duration_ms: None,
                error: None,
            },
        );
    }

    pub fn set_capturing(&self, id: &str, ports: Vec<u16>, blocked: Option<Blocked>) {
        let mut inner = self.inner.lock().unwrap();
        if inner.capturing.get(id).map_or(&[][..], Vec::as_slice) == ports && inner.blocked.get(id) == blocked.as_ref() {
            return;
        }
        inner.capturing.insert(id.to_string(), ports);
        match blocked {
            Some(b) => inner.blocked.insert(id.to_string(), b),
            None => inner.blocked.remove(id),
        };
        inner.dirty.insert(id.to_string());
    }

    /// 이 포트에 끼어들어 기록하고 있는 서비스
    pub fn capturing_on(&self, port: u16) -> Option<String> {
        self.inner.lock().unwrap().capturing.iter().find(|(_, p)| p.contains(&port)).map(|(id, _)| id.clone())
    }

    pub fn list(&self, id: &str) -> CallList {
        let inner = self.inner.lock().unwrap();
        CallList {
            calls: inner.calls.get(id).map(|l| l.iter().rev().map(Call::summary).collect()).unwrap_or_default(),
            capturing: inner.capturing.get(id).cloned().unwrap_or_default(),
            blocked: inner.blocked.get(id).cloned(),
        }
    }

    pub fn detail(&self, id: &str, call_id: u64) -> Result<CallDetail, String> {
        self.find(id, call_id).map(|c| c.detail())
    }

    fn find(&self, id: &str, call_id: u64) -> Result<Call, String> {
        let inner = self.inner.lock().unwrap();
        inner
            .calls
            .get(id)
            .and_then(|l| l.iter().find(|c| c.id == call_id))
            .cloned()
            .ok_or_else(|| format!("이미 지워진 호출입니다 (최근 {MAX_CALLS}건만 보관합니다)."))
    }

    pub fn clear(&self, id: &str) {
        let mut inner = self.inner.lock().unwrap();
        inner.calls.remove(id);
        inner.dirty.insert(id.to_string());
    }

    /// 지난번 이후 바뀐 서비스
    pub fn take_dirty(&self) -> Vec<String> {
        std::mem::take(&mut self.inner.lock().unwrap().dirty).into_iter().collect()
    }

    /// 가장 최근에 기록한 로그인 정보 (헤더마다 마지막으로 보인 값)
    fn latest_auth(&self, id: &str) -> Headers {
        let inner = self.inner.lock().unwrap();
        let Some(list) = inner.calls.get(id) else { return Vec::new() };
        let seen = |name: &str| {
            list.iter()
                .rev()
                .filter(|c| c.source == CallSource::Captured)
                .find_map(|c| c.req_headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).cloned())
        };
        AUTH_HEADERS.iter().filter_map(|n| seen(n)).collect()
    }

    /// 요청을 보내고 결과를 목록에 남긴다. 연결 실패도 결과로 남긴다.
    pub fn send(&self, id: &str, req: SendRequest) -> Result<CallDetail, String> {
        let origin = req.from.map(|c| self.find(id, c)).transpose()?;
        let method = req.method.trim().to_ascii_uppercase();
        if !is_token(&method) || method == "CONNECT" {
            return Err(format!("메서드가 올바르지 않습니다: {}", req.method));
        }
        let target = encode_target(req.target.trim())?;
        let mut headers: Headers = Vec::new();
        for (k, v) in &req.headers {
            if !is_token(k) || v.contains(['\r', '\n']) {
                return Err(format!("헤더가 올바르지 않습니다: {k}"));
            }
            if !DROP_ON_SEND.iter().any(|d| k.eq_ignore_ascii_case(d)) {
                headers.push((k.clone(), v.clone()));
            }
        }
        if req.fresh_auth {
            for (k, v) in self.latest_auth(id) {
                headers.retain(|(h, _)| !h.eq_ignore_ascii_case(&k));
                headers.push((k, v));
            }
        }
        let body = match (&req.body, &origin) {
            (Some(text), _) => match charset_of(&headers) {
                Some(cs) => cs.encode(text).0.into_owned(),
                None => text.clone().into_bytes(),
            },
            (None, Some(c)) if c.req_body.truncated() => {
                return Err(format!(
                    "본문이 {}KB를 넘어 앞부분만 기록했습니다. 그대로 다시 보낼 수 없습니다.",
                    MAX_BODY / 1024
                ));
            }
            (None, Some(c)) => c.req_body.bytes.clone(),
            (None, None) => Vec::new(),
        };
        if header(&headers, "host").is_none() {
            headers.insert(0, ("Host".into(), format!("localhost:{}", req.port)));
        }
        if header(&headers, "user-agent").is_none() {
            // 앞단 프록시를 거쳐 돌아온 요청이 한 번 더 기록되지 않게 한다
            headers.push(("User-Agent".into(), PROBE_AGENT.into()));
        }
        if !body.is_empty() || !matches!(method.as_str(), "GET" | "HEAD" | "DELETE" | "OPTIONS") {
            headers.push(("Content-Length".into(), body.len().to_string()));
        }
        headers.push(("Connection".into(), "close".into()));

        // 기록 중이면 서버로 바로 보낸다 (지나가며 한 번 더 기록되지 않게)
        let tapped = self.inner.lock().unwrap().capturing.get(id).is_some_and(|p| p.contains(&req.port));
        let hosts: &[IpAddr] =
            if tapped { &[IpAddr::V4(SERVER_SIDE)] } else { &[IpAddr::V4(Ipv4Addr::LOCALHOST), IpAddr::V6(Ipv6Addr::LOCALHOST)] };
        let call = exchange(req.port, hosts, &method, &target, &headers, &body);
        let call_id = self.add(id, call);
        self.detail(id, call_id)
    }
}

/// 요청 하나를 보내고 응답을 끝까지 읽는다.
fn exchange(port: u16, hosts: &[IpAddr], method: &str, target: &str, headers: &Headers, body: &[u8]) -> Call {
    let mut raw = format!("{method} {target} HTTP/1.1\r\n").into_bytes();
    for (k, v) in headers {
        raw.extend_from_slice(format!("{k}: {v}\r\n").as_bytes());
    }
    raw.extend_from_slice(b"\r\n");
    raw.extend_from_slice(body);

    let mut conn = Conn::new(port, CallSource::Replay);
    conn.request(&raw);
    let began = Instant::now();
    let mut talk = || -> Result<Option<Call>, String> {
        let mut s = hosts
            .iter()
            .find_map(|h| TcpStream::connect_timeout(&(*h, port).into(), Duration::from_secs(2)).ok())
            .ok_or_else(|| format!("{port} 포트에 연결하지 못했습니다. 서비스가 실행 중인지 확인하세요."))?;
        let _ = s.set_nodelay(true);
        let fail = |e: std::io::Error| format!("요청을 보내지 못했습니다: {e}");
        s.set_write_timeout(Some(SEND_TIMEOUT)).map_err(fail)?;
        // 본문을 다 받기 전에 응답하고 닫는 서버도 있으므로, 쓰기에 실패해도 응답을 읽어 본다
        let sent = s.write_all(&raw);
        let mut buf = [0u8; 16 * 1024];
        loop {
            let left = SEND_TIMEOUT.saturating_sub(began.elapsed());
            if left.is_zero() {
                return Err(format!("{}초 동안 응답이 끝나지 않아 그만두었습니다.", SEND_TIMEOUT.as_secs()));
            }
            s.set_read_timeout(Some(left)).map_err(fail)?;
            match s.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => conn.response(&buf[..n]),
                Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => continue,
                Err(_) => break,
            }
            if let Some(c) = conn.take().pop() {
                return Ok(Some(c));
            }
            if conn.ex.off {
                return Err("HTTP 응답이 아니라서 읽지 못했습니다 (https 서버일 수 있습니다).".into());
            }
        }
        sent.map_err(fail)?;
        Ok(None)
    };
    match talk() {
        Ok(Some(c)) => c,
        Ok(None) => conn.close().pop().expect("보낸 요청"),
        Err(e) => {
            let mut c = match conn.ex.open.pop_front() {
                Some(o) => o.call,
                None => conn.close().pop().expect("보낸 요청"),
            };
            c.duration_ms = Some(began.elapsed().as_millis() as u64);
            c.error = Some(e);
            c
        }
    }
}

fn is_token(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// 경로를 요청 줄에 넣을 수 있게 한다: 한글·공백은 퍼센트 인코딩, 이미 인코딩된 부분은 그대로 둔다.
fn encode_target(target: &str) -> Result<String, String> {
    if !target.starts_with('/') {
        return Err("주소는 /로 시작해야 합니다 (예: /api/users?page=1).".into());
    }
    let target = target.split('#').next().unwrap_or(target);
    let mut out = String::with_capacity(target.len());
    for b in target.bytes() {
        if b <= b' ' || b >= 0x7f || matches!(b, b'"' | b'<' | b'>' | b'\\' | b'^' | b'`' | b'{' | b'|' | b'}') {
            out.push_str(&format!("%{b:02X}"));
        } else {
            out.push(b as char);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drive(req: &[u8], res: &[u8], step: usize) -> Vec<Call> {
        let mut c = Conn::new(3001, CallSource::Captured);
        req.chunks(step).for_each(|d| c.request(d));
        res.chunks(step).for_each(|d| c.response(d));
        let mut out = c.take();
        out.extend(c.close());
        out
    }

    fn text(b: &BodyView) -> &str {
        b.text.as_deref().unwrap_or("<이진>")
    }

    #[test]
    fn pairs_requests_with_responses_at_any_split() {
        let req = "POST /api/login?next=%2F HTTP/1.1\r\nHost: localhost:3001\r\nContent-Type: application/json\r\nContent-Length: 18\r\n\r\n{\"id\":\"홍길동\"}\
                   GET /api/me HTTP/1.1\r\nHost: localhost:3001\r\nCookie: S=1\r\n\r\n";
        let res = "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n4;x=y\r\n{\"ok\r\n7\r\n\":true}\r\n0\r\nX-T: 1\r\n\r\n\
                   HTTP/1.1 204 No Content\r\n\r\n";
        for step in [1, 2, 3, 7, 64, 4096] {
            let calls = drive(req.as_bytes(), res.as_bytes(), step);
            assert_eq!(calls.len(), 2, "step {step}");
            let d = calls[0].detail();
            assert_eq!((d.summary.method.as_deref(), d.summary.target.as_str()), (Some("POST"), "/api/login?next=%2F"));
            assert_eq!(text(&d.req_body), "{\"id\":\"홍길동\"}");
            assert_eq!(d.summary.status, Some(201));
            assert_eq!(text(&d.res_body), "{\"ok\":true}");
            assert_eq!(d.summary.error, None);
            assert_eq!(calls[1].status, Some(204));
            assert_eq!(header(&calls[1].req_headers, "cookie"), Some("S=1"));
        }
    }

    #[test]
    fn body_until_close_and_broken_connections() {
        let calls = drive(b"GET /a HTTP/1.1\r\n\r\n", b"HTTP/1.0 200 OK\r\n\r\nhello", 3);
        assert_eq!((text(&calls[0].detail().res_body), calls[0].error.as_deref()), ("hello", None));
        let calls = drive(b"GET /a HTTP/1.1\r\n\r\n", b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhel", 5);
        assert!(calls[0].error.as_deref().unwrap().contains("받는 중"));
        let calls = drive(b"GET /a HTTP/1.1\r\n\r\n", b"", 5);
        assert!(calls[0].error.as_deref().unwrap().contains("응답 없이"));
        // HEAD 응답은 길이가 적혀 있어도 본문이 없다
        let calls = drive(
            b"HEAD /a HTTP/1.1\r\n\r\nGET /b HTTP/1.1\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nb",
            4,
        );
        assert_eq!(calls.len(), 2);
        assert_eq!(text(&calls[1].detail().res_body), "b");
    }

    #[test]
    fn ignores_what_is_not_http1() {
        assert!(drive(b"\x16\x03\x01\x02\x00\x01\n\n\r\n\r\n", b"\x16\x03\x03", 4).is_empty(), "TLS");
        assert!(drive(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", b"", 4).is_empty(), "HTTP/2");
        // WebSocket: 전환 요청까지만 기록하고 뒤는 읽지 않는다
        let calls = drive(b"GET /ws HTTP/1.1\r\nUpgrade: websocket\r\n\r\n\x81\x05hello", b"HTTP/1.1 101 Switching Protocols\r\n\r\n\x81\x02ok", 9);
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].status, Some(101));
    }

    #[test]
    fn keeps_only_the_front_of_big_bodies() {
        let big = vec![b'a'; MAX_BODY + 10];
        let mut res = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", big.len()).into_bytes();
        res.extend_from_slice(&big);
        let d = drive(b"GET /big HTTP/1.1\r\n\r\n", &res, 8192)[0].detail();
        assert_eq!((d.res_body.size, d.res_body.truncated), (big.len() as u64, true));
        assert_eq!(text(&d.res_body).len(), MAX_BODY);
    }

    #[test]
    fn shows_text_in_its_charset() {
        let h = |v: &str| vec![("Content-Type".to_string(), v.to_string())];
        let body = |b: &[u8]| {
            let mut x = Body::default();
            x.push(b);
            x
        };
        let euc = EUC_KR.encode("한글").0.into_owned();
        assert_eq!(text(&view_body(&body(&euc), &h("text/html; charset=EUC-KR"))), "한글");
        assert_eq!(text(&view_body(&body(&euc), &Vec::new())), "한글");
        assert!(view_body(&body(b"\x89PNG\x00\x01"), &h("image/png")).text.is_none());
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all("압축 본문".as_bytes()).unwrap();
        let gz = body(&gz.finish().unwrap());
        assert_eq!(text(&view_body(&gz, &vec![("content-encoding".into(), "gzip".into())])), "압축 본문");
    }

    #[test]
    fn hub_keeps_recent_and_skips_noise() {
        let hub = CallHub::default();
        for i in 0..MAX_CALLS + 5 {
            hub.logged("a", None, 3001, &format!("/api/{i}"));
        }
        let list = hub.list("a").calls;
        assert_eq!(list.len(), MAX_CALLS);
        assert_eq!(list[0].target, format!("/api/{}", MAX_CALLS + 4), "최근이 앞");
        // 같은 줄이 연달아 찍히면 한 번
        hub.logged("b", Some("GET".into()), 3001, "/api/x");
        hub.logged("b", None, 3001, "/api/x");
        hub.logged("b", None, 3001, "/assets/app.js?v=1");
        assert_eq!(hub.list("b").calls.len(), 1);
        for (req, res) in [
            ("OPTIONS /api HTTP/1.1\r\n\r\n", "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
            ("GET /logo HTTP/1.1\r\n\r\n", "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 0\r\n\r\n"),
            ("GET /health HTTP/1.1\r\nUser-Agent: ServicesDashboard\r\n\r\n", "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
        ] {
            drive(req.as_bytes(), res.as_bytes(), 99).into_iter().for_each(|c| hub.captured("c", c));
        }
        assert!(hub.list("c").calls.is_empty());
        assert!(hub.take_dirty().contains(&"a".to_string()));
        assert!(hub.take_dirty().is_empty());
        hub.clear("a");
        assert!(hub.list("a").calls.is_empty());
        assert!(hub.detail("a", 1).unwrap_err().contains("이미 지워진"));
    }

    /// 기록한 호출의 주소가 로그에 찍혀도 한 번만 보이고, 기록하지 못한 호출은 로그로 남는다
    #[test]
    fn captured_calls_replace_their_log_lines() {
        let hub = CallHub::default();
        let call = |target: &str| drive(format!("GET {target} HTTP/1.1\r\n\r\n").as_bytes(), b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n", 99).pop().unwrap();
        let seen = || hub.list("s").calls.iter().map(|c| (c.source, c.target.clone())).collect::<Vec<_>>();
        let a = call("/api/a?x=1");
        hub.logged("s", None, 3001, "/api/a"); // 처리 중에 찍힌 로그
        hub.logged("s", None, 3001, "/api/other");
        hub.captured("s", a);
        hub.logged("s", None, 3001, "/api/a"); // 응답 직후에 찍힌 로그
        assert_eq!(seen(), [(CallSource::Captured, "/api/a?x=1".to_string()), (CallSource::Log, "/api/other".to_string())]);
    }

    /// 큰 본문이 이어져도 메모리를 정해진 만큼만 쓴다
    #[test]
    fn hub_limits_total_bytes() {
        let hub = CallHub::default();
        let body = "x".repeat(MAX_BODY);
        let res = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {MAX_BODY}\r\n\r\n{body}");
        let call = drive(b"GET /api/big HTTP/1.1\r\n\r\n", res.as_bytes(), 1 << 20).pop().unwrap();
        for _ in 0..MAX_CALLS {
            hub.captured("s", call.clone());
        }
        assert_eq!(hub.list("s").calls.len(), MAX_BYTES / MAX_BODY);
    }

    #[test]
    fn finds_method_written_before_url() {
        let m = |l: &str| method_in_log(l, "/api/x");
        assert_eq!(m("요청 POST http://localhost:3001/api/x 완료").as_deref(), Some("POST"));
        assert_eq!(m("[PUT] 'http://localhost:3001/api/x'").as_deref(), Some("PUT"));
        assert_eq!(m(">>> StopWatch 'http://localhost:3001/api/x': running time"), None);
    }

    #[test]
    fn encodes_targets() {
        assert_eq!(encode_target("/a?name=홍 길&x=%20").unwrap(), "/a?name=%ED%99%8D%20%EA%B8%B8&x=%20");
        assert!(encode_target("http://example.com/").is_err());
    }

    /// 요청 하나마다 받은 그대로를 돌려주는 서버
    fn echo_server() -> u16 {
        // 진짜 서버처럼 모든 주소로 열면 방화벽 창이 뜰 수 있어, 끼어든 뒤에 쓰는 주소로만 연다
        let l = TcpListener::bind((SERVER_SIDE, 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        thread::spawn(move || {
            for s in l.incoming() {
                let mut s = s.unwrap();
                thread::spawn(move || {
                    let mut c = Conn::new(0, CallSource::Captured);
                    let mut buf = [0u8; 4096];
                    while let Ok(n @ 1..) = s.read(&mut buf) {
                        c.request(&buf[..n]);
                        while c.ex.open.front().is_some_and(|o| {
                            header(&o.call.req_headers, "content-length").map_or(0, |v| v.parse().unwrap()) == o.call.req_body.total
                        }) {
                            let call = c.ex.open.pop_front().unwrap().call;
                            let out = format!(
                                "{} {} auth={} body={}",
                                call.method.unwrap(),
                                call.target,
                                header(&call.req_headers, "authorization").unwrap_or("-"),
                                String::from_utf8_lossy(&call.req_body.bytes)
                            );
                            let _ = s.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{out}", out.len()).as_bytes());
                        }
                    }
                });
            }
        });
        port
    }

    fn ask(port: u16, raw: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.write_all(raw.as_bytes()).unwrap();
        s.shutdown(Shutdown::Write).unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        out
    }

    #[test]
    fn tap_relays_records_and_resends() {
        let port = echo_server();
        let hub = Arc::new(CallHub::default());
        let sink: CallSink = {
            let hub = hub.clone();
            Arc::new(move |c| hub.captured("s", c))
        };
        let tap = Tap::open(port, server_behind(port), sink.clone()).unwrap();
        hub.set_capturing("s", vec![port], None);
        assert_eq!(hub.capturing_on(port).as_deref(), Some("s"));

        let out = ask(port, "POST /api/a HTTP/1.1\r\nHost: localhost\r\nAuthorization: old\r\nContent-Length: 3\r\n\r\nabcGET /api/b HTTP/1.1\r\nAuthorization: new\r\n\r\n");
        assert!(out.contains("POST /api/a auth=old body=abc") && out.contains("GET /api/b auth=new body="), "{out}");
        let list = hub.list("s");
        assert_eq!(list.capturing, vec![port]);
        assert_eq!(list.calls.iter().map(|c| c.target.as_str()).collect::<Vec<_>>(), ["/api/b", "/api/a"]);
        let first = hub.detail("s", list.calls[1].id).unwrap();
        assert_eq!(text(&first.req_body), "abc");
        assert!(text(&first.res_body).contains("body=abc"));

        // 그대로 다시: 원래 입력·원래 로그인 정보
        let mut req = SendRequest {
            from: Some(first.summary.id),
            port,
            method: "post".into(),
            target: first.summary.target.clone(),
            headers: first.req_headers.clone(),
            body: None,
            fresh_auth: false,
        };
        let r = hub.send("s", req.clone()).unwrap();
        assert_eq!((r.summary.status, text(&r.res_body)), (Some(200), "POST /api/a auth=old body=abc"));
        assert_eq!(r.summary.source, CallSource::Replay);
        // 고쳐서, 최근 로그인 정보로
        req.target = "/api/a?q=한".into();
        req.body = Some("바뀜".into());
        req.fresh_auth = true;
        let r = hub.send("s", req.clone()).unwrap();
        assert_eq!(text(&r.res_body), "POST /api/a?q=%ED%95%9C auth=new body=바뀜");
        assert_eq!(hub.list("s").calls.len(), 4, "다시 호출은 한 번씩만 남는다");
        req.headers.push(("X".into(), "a\r\nY: b".into()));
        assert!(hub.send("s", req).unwrap_err().contains("헤더"));

        // 멈추면 포트를 바로 놓는다 (열린 연결이 있어도)
        let idle = TcpStream::connect(("127.0.0.1", port)).unwrap();
        thread::sleep(Duration::from_millis(100));
        drop(tap);
        assert!(TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(300)).is_err());
        drop(idle);

        // 끄기만 하면(detach) 새 연결은 받지 않지만 열려 있던 연결은 끊지 않고, 기록은 하지 않는다
        let tap = Tap::open(port, server_behind(port), sink).expect("같은 포트를 다시 연다");
        let mut open = TcpStream::connect(("127.0.0.1", port)).unwrap();
        thread::sleep(Duration::from_millis(100));
        tap.detach();
        assert!(TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(300)).is_err());
        open.write_all(b"GET /late HTTP/1.1\r\n\r\n").unwrap();
        let mut buf = [0u8; 256];
        let n = open.read(&mut buf).unwrap();
        assert!(String::from_utf8_lossy(&buf[..n]).contains("GET /late"));
        assert_eq!(hub.list("s").calls.len(), 4);
    }

    #[test]
    fn send_reports_connection_failure_as_result() {
        let hub = CallHub::default();
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let req = SendRequest { from: None, port, method: "GET".into(), target: "/".into(), headers: vec![], body: None, fresh_auth: false };
        let r = hub.send("s", req).unwrap();
        assert!(r.summary.error.unwrap().contains("연결하지 못했습니다"));
        assert_eq!(hub.list("s").calls.len(), 1);
    }
}
