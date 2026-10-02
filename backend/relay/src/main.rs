//! superlite-backend — 앱 인스턴스당 1개. 웹(정적) 서빙 + WS 인터페이스.
//! 중계 본체는 lib(serve) — 여기는 env 해석과 bind 만 한다.
//!
//! 실행: superlite-backend [워크스페이스루트]  (기본 cwd)   superlite-backend --version
//!   SUPERLITE_HTTP=127.0.0.1:8795  SUPERLITE_DIST=front/dist   (포트 0 이면 OS 가 고르고 기동 줄이 실제 주소를 알린다)
//!   SUPERLITE_PASSWORD=<비밀번호>  — 설정 시 접속마다 비밀번호 입력(쿠키) 또는 Authorization: Bearer 필수.
//!   loopback 밖 노출은 비밀번호 설정이 운영 규약이다 — 코드는 빈 값만 거부하고 미설정(무인증)은 막지 않는다
//!   SUPERLITE_PLUGINS_DIR=plugins  — 동봉 플러그인 폴더 우회 (기본은 실행 파일 옆 plugins/, Plugins 뷰 Built-in 절)
//!   SUPERLITE_SESSION_GRACE_SECS=43200  — 끊긴 세션의 터미널 유지 시간 (폰 화면 잠금 대비, 데몬 기본 300 과 별개)

use std::path::PathBuf;

use tokio::net::TcpListener;

#[tokio::main]
async fn main() {
    if std::env::args().any(|a| a == "--version") {
        println!("{}", superlite_common::version_line("superlite-backend"));
        return;
    }
    let root = std::env::args()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::current_dir().unwrap());
    // plain: Windows verbatim 루트는 '/' 와이어 경로·자식 cwd 를 깨뜨린다 (common 참조)
    let root =
        superlite_common::plain(root.canonicalize().expect("워크스페이스 루트 경로가 존재해야 한다"));
    // 네트워크 노출 지점은 여기 하나 — 기본은 localhost. 개발 LAN 접근은 vite(8793)가 프록시.
    let addr = std::env::var("SUPERLITE_HTTP").unwrap_or_else(|_| "127.0.0.1:8795".into());
    // 빌드된 프론트가 있으면 서빙. 개발 중엔 vite 가 프론트를 서빙하고 /ws 만 여기로 프록시.
    let dist = std::env::var("SUPERLITE_DIST").unwrap_or_else(|_| "front/dist".into());

    let password = match std::env::var("SUPERLITE_PASSWORD") {
        // WHY: 값 계산이 빈 문자열을 낳은 배포 스크립트가 조용히 무인증 노출로 빠지지 않게
        Ok(t) if t.is_empty() => {
            eprintln!("superlite-backend: SUPERLITE_PASSWORD 가 비어 있다 — 무인증으로 열지 않는다");
            std::process::exit(1);
        }
        Ok(t) => Some(t),
        Err(_) => None,
    };
    let auth = if password.is_some() { "password" } else { "off" };
    let listener = TcpListener::bind(&addr).await.expect("bind 실패 (SUPERLITE_HTTP 로 변경)");
    // WHY: env 문자열이 아니라 실제 바인딩된 주소를 찍는다 — SUPERLITE_HTTP 의 포트를 0 으로 주면
    //      OS 가 빈 포트를 고르고 이 줄이 그 값을 알린다. check 하니스가 이 규약을 쓴다: 고정 포트는
    //      다른 워크트리의 백엔드와 충돌했고, 그때 하니스가 bind 실패를 못 보고 남의 서버에 붙어
    //      남의 워크스페이스를 대상으로 검사했다 (ticket check-tmux-conf-broken)
    let addr = listener.local_addr().map(|a| a.to_string()).unwrap_or(addr);
    // dist 는 cwd 상대 기본값 — 다른 디렉터리에서 띄우면 404 만 나므로 경로를 같이 찍는다
    eprintln!("superlite-backend: http://{addr} root={} dist={dist} auth={auth}", root.display());
    superlite_backend::serve(listener, superlite_backend::SessionRoots::Fixed(root), password, Some(dist)).await;
}
