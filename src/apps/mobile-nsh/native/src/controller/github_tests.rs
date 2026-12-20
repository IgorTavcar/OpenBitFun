use super::*;
use crate::keystore::PrivateFile;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

/// Receives one request from the real native client and answers as the account authority/directory.
async fn exchange(listener: &TcpListener, expected: &str, status: u16, answer: Value) -> Value {
    let (socket, _) = listener.accept().await.unwrap();
    let mut reader = BufReader::new(socket);
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    assert_eq!(line.trim_end(), format!("{expected} HTTP/1.1"));
    let mut length = 0;
    loop {
        line.clear();
        assert!(reader.read_line(&mut line).await.unwrap() > 0);
        if line == "\r\n" {
            break;
        }
        if let Some((key, value)) = line.split_once(':') {
            if key.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().unwrap();
            }
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).await.unwrap();
    let response = answer.to_string();
    reader.get_mut().write_all(format!("HTTP/1.1 {status} Result\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).as_bytes()).await.unwrap();
    if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body).unwrap()
    }
}

#[tokio::test]
async fn github_registers_the_phone_and_restores_its_account_after_a_directory_retry() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let dir = std::env::temp_dir().join(format!("obf-github-{}", crypto::new_device_id()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = || {
        Box::new(PrivateFile {
            path: dir.join("account"),
        }) as Box<dyn SecretStore>
    };
    let config = Config {
        auth_url: base.clone(),
        directory_url: base,
        data_dir: dir.clone(),
    };
    let phone = Controller::load(config.clone(), store()).unwrap();
    let authority = tokio::spawn(async move {
        exchange(&listener, "POST /auth/desktop/start", 200, json!({
            "transactionId":"txn", "transactionSecret":"private", "expiresAt":account::now_secs()+600,
            "pollIntervalSeconds":3, "authorizationUrl":"https://github.com/login/oauth/authorize?state=test"
        })).await;
        let proof = json!({"transactionId":"txn", "transactionSecret":"private"});
        assert_eq!(
            exchange(
                &listener,
                "POST /auth/desktop/poll",
                200,
                json!({"status":"pending"})
            )
            .await,
            proof
        );
        assert_eq!(exchange(&listener, "POST /auth/desktop/poll", 200, json!({"status":"authorized","tokens":{
            "accessToken":"access","refreshToken":"refresh","accessExpiresAt":account::now_secs()+300,"refreshExpiresAt":account::now_secs()+600
        }})).await, proof);
        let profile = json!({"user":{"login":"octocat"}});
        exchange(&listener, "GET /me", 200, profile.clone()).await;
        let first = exchange(
            &listener,
            "POST /api/auth/login",
            503,
            json!({"error":"busy"}),
        )
        .await;
        exchange(&listener, "GET /me", 200, profile).await;
        let retry = exchange(
            &listener,
            "POST /api/auth/login",
            200,
            json!({"token":"directory", "user_id":"42"}),
        )
        .await;
        assert_eq!(first, retry);
        assert_eq!(retry["device_kind"], "mobile");
        assert_eq!(retry["access_token"], "access");
        retry
    });
    let challenge = phone.start_github().await.unwrap();
    assert_eq!(challenge["transactionId"], "txn");
    assert!(!challenge.to_string().contains("private"));
    assert_eq!(
        phone.poll_github("stale").await.unwrap()["status"],
        "expired"
    );
    assert_eq!(phone.poll_github("txn").await.unwrap()["status"], "pending");
    assert!(phone.poll_github("txn").await.is_err());
    assert!(phone.restore().await.is_null());
    let result = phone.poll_github("txn").await.unwrap();
    let registration = authority.await.unwrap();
    assert_eq!(result["status"], "authorized");
    assert_eq!(result["account"]["deviceId"], registration["device_id"]);
    assert_eq!(result["account"]["identity"]["displayName"], "octocat");
    assert_eq!(result["account"]["identity"]["provider"], "github");
    assert_eq!(
        Controller::load(config, store()).unwrap().restore().await,
        result["account"]
    );
    assert_eq!(phone.poll_github("txn").await.unwrap()["status"], "expired");
    std::fs::remove_dir_all(dir).unwrap();
}
