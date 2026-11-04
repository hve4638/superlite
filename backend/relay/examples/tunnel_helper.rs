//! 시험용 원격 헬퍼 — 데몬의 --tunnel 과 같은 규약의 작은 실행 파일 (relay 시험은 데몬 바이너리에 기대지 않는다). 데몬 스트림은 echo 다
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[tokio::main]
async fn main() {
    let (r, mut w) = (tokio::io::stdin(), tokio::io::stdout());
    w.write_all(format!("{}\n", superlite_tunnel::HELLO).as_bytes()).await.unwrap();
    w.flush().await.unwrap();
    let echo = || async {
        let (a, mut b) = tokio::io::duplex(1 << 16);
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = b.read(&mut buf).await {
                if n == 0 || b.write_all(&buf[..n]).await.is_err() {
                    break;
                }
            }
        });
        Ok::<_, String>(a)
    };
    superlite_tunnel::serve(r, w, echo, std::time::Duration::from_secs(600)).await;
    std::process::exit(0);
}
