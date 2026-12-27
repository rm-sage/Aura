// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! reqwest's `gzip` and `brotli` features are on for JSON, and they apply to
//! every client that does not opt out. A client that moves bytes (the bridge,
//! downloads, casting, the runtime binaries, theme audio) must opt out:
//! decoding removes Content-Length, which download completion and the size caps
//! depend on, and a decoded body cannot be appended to a partial file. A Range
//! request gets no exemption from reqwest. Each of those clients has a test
//! calling `assert_raw_bytes`; a new one needs the same.

use std::io::Write;

use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn gzip(data: &[u8]) -> Vec<u8> {
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    enc.write_all(data).unwrap();
    enc.finish().unwrap()
}

/// One GET against a loopback origin that answers `body` marked as gzip
/// whatever it was asked for. Returns the request's Accept-Encoding and the
/// response.
async fn get(client: &reqwest::Client, range: bool, body: Vec<u8>) -> (Option<String>, reqwest::Response) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/file", listener.local_addr().unwrap());
    let origin = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            head.push(sock.read_u8().await.unwrap());
        }
        let reply = format!(
            "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len(),
        );
        sock.write_all(reply.as_bytes()).await.unwrap();
        sock.write_all(&body).await.unwrap();
        String::from_utf8(head).unwrap()
    });
    let mut req = client.get(url);
    if range {
        req = req.header(reqwest::header::RANGE, "bytes=0-");
    }
    let resp = req.send().await.unwrap();
    let asked = origin.await.unwrap().lines().find_map(|l| {
        let (name, value) = l.split_once(':')?;
        name.eq_ignore_ascii_case("accept-encoding").then(|| value.trim().to_string())
    });
    (asked, resp)
}

/// `client` asks for no compression, ranged or not, and hands over the
/// origin's bytes and length untouched even when the origin compresses anyway.
pub(crate) async fn assert_raw_bytes(client: &reqwest::Client) {
    let wire = gzip(&[7u8; 4096]);
    for range in [false, true] {
        let (asked, resp) = get(client, range, wire.clone()).await;
        assert_eq!(asked, None, "a byte-moving client asked for compression (range: {range})");
        assert_eq!(resp.content_length(), Some(wire.len() as u64));
        assert_eq!(resp.bytes().await.unwrap(), wire);
    }
}

/// The other half: a plain client does negotiate, and decodes. Without it the
/// tests above would also pass with the features missing.
#[tokio::test]
async fn a_default_client_negotiates_and_decodes() {
    let client = reqwest::Client::new();
    let json = br#"{"name":"aura"}"#;
    for range in [false, true] {
        let (asked, resp) = get(&client, range, gzip(json)).await;
        assert_eq!(asked.as_deref(), Some("gzip,br"));
        assert_eq!(resp.content_length(), None);
        assert_eq!(&resp.bytes().await.unwrap()[..], json);
    }
}
