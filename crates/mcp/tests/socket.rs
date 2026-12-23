//! The agent socket end to end: the hello line, MCP through rmcp, and the cut-offs.

use std::sync::Arc;
use std::time::Duration;

use hyperbox_core::contract::model::AccountId;
use hyperbox_mcp::access::{Access, Column};
use hyperbox_mcp::agents::{Agents, Kind};
use hyperbox_mcp::hub::Hub;
use hyperbox_mcp::server;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};

mod common;
use common::FakeHost;

struct Client {
    read: BufReader<OwnedReadHalf>,
    write: OwnedWriteHalf,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn routine_calls_do_not_announce_a_changed_tool_list() {
    unchanged_tools_after_activity(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn other_agent_activity_does_not_announce_a_changed_tool_list() {
    unchanged_tools_after_activity(true).await;
}

async fn unchanged_tools_after_activity(other_agent: bool) {
    use hyperbox_mcp::access::Preset;

    let dir = tempfile::tempdir().unwrap();
    let agents = Arc::new(Agents::in_memory().unwrap());
    let columns = [1, 2].map(|n| Column {
        account: AccountId(n),
        calendar: true,
    });
    let mut access = Access::new(&columns);
    let (agent, key) = agents.add("Test", Kind::Other, &access).unwrap();
    let (other, _) = agents.add("Other", Kind::Other, &access).unwrap();
    agents.set_allowed(true).unwrap();
    let hub = Arc::new(Hub::new(Arc::clone(&agents), Arc::new(FakeHost::default())));
    let listener = server::bind(dir.path()).unwrap().unwrap();
    let serving = tokio::spawn(server::serve(hub, listener));
    let (mut client, answer) = Client::hello(&server::socket_path(dir.path()), &key).await;
    assert_eq!(answer, server::OK);
    client
        .send(
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": {},
        "clientInfo": {"name": "test", "version": "1"}}}),
        )
        .await;
    client.answer(1).await.unwrap();
    client
        .send(json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))
        .await;
    // A real list request is the initialization barrier before changing access.
    client
        .send(json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}))
        .await;
    client.answer(2).await.unwrap();
    access.set_preset(Preset::Organize, &columns);
    agents.set_access(agent.id, &access).unwrap();
    let notification: Value = serde_json::from_str(&client.line().await.unwrap()).unwrap();
    assert_eq!(notification["method"], "notifications/tools/list_changed");

    let activity = agents.subscribe();
    if other_agent {
        agents.touch(other.id);
    } else {
        client
            .send(
                json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {
            "name": "hyperbox_status", "arguments": {}}}),
            )
            .await;
        loop {
            let response: Value = serde_json::from_str(&client.line().await.unwrap()).unwrap();
            assert_ne!(response["method"], "notifications/tools/list_changed");
            if response["id"] == 3 {
                assert_eq!(response["result"]["isError"], false);
                break;
            }
        }
    }
    assert!(
        activity.has_changed().unwrap(),
        "the app still sees activity"
    );
    let mut line = String::new();
    assert!(
        tokio::time::timeout(Duration::from_millis(200), client.read.read_line(&mut line))
            .await
            .is_err(),
        "activity changes no tools: {line}"
    );
    serving.abort();
}

impl Client {
    async fn hello(path: &std::path::Path, key: &str) -> (Self, String) {
        let stream = UnixStream::connect(path).await.unwrap();
        let (read, mut write) = stream.into_split();
        write
            .write_all(format!("{} {key}\n", server::HELLO).as_bytes())
            .await
            .unwrap();
        let mut client = Client {
            read: BufReader::new(read),
            write,
        };
        let answer = client.line().await.unwrap_or_default();
        (client, answer.trim_end().to_owned())
    }

    async fn line(&mut self) -> Option<String> {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(5), self.read.read_line(&mut line))
            .await
            .expect("an answer in time")
            .ok()?;
        (n > 0).then_some(line)
    }

    async fn send(&mut self, message: Value) {
        self.write
            .write_all(format!("{message}\n").as_bytes())
            .await
            .unwrap();
    }

    /// The answer to request `id`, skipping notifications.
    async fn answer(&mut self, id: i64) -> Option<Value> {
        loop {
            let line = self.line().await?;
            let value: Value = serde_json::from_str(&line).unwrap();
            if value["id"] == id {
                return Some(value);
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_agent_connects_with_its_key_only_and_a_new_key_cuts_it_off() {
    let dir = tempfile::tempdir().unwrap();
    let agents = Arc::new(Agents::in_memory().unwrap());
    let columns = [1, 2].map(|n| Column {
        account: AccountId(n),
        calendar: true,
    });
    let (agent, key) = agents
        .add("Claude Code", Kind::Claude, &Access::new(&columns))
        .unwrap();
    let hub = Arc::new(Hub::new(Arc::clone(&agents), Arc::new(FakeHost::default())));
    let listener = server::bind(dir.path())
        .unwrap()
        .expect("no other Hyperbox");
    tokio::spawn(server::serve(Arc::clone(&hub), listener));
    let path = server::socket_path(dir.path());
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600, "user only");
    }

    let (_, answer) = Client::hello(&path, &key).await;
    assert_eq!(answer, server::OFF, "agent access is off by default");
    agents.set_allowed(true).unwrap();
    let (_, answer) = Client::hello(&path, "hbk_wrongwrongwrong").await;
    assert_eq!(answer, server::BAD_KEY);

    let (mut client, answer) = Client::hello(&path, &key).await;
    assert_eq!(answer, server::OK);
    client
        .send(
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "test", "version": "1"}}}),
        )
        .await;
    let init = client.answer(1).await.unwrap();
    assert_eq!(init["result"]["serverInfo"]["name"], "hyperbox");
    client
        .send(json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))
        .await;
    client
        .send(json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}))
        .await;
    let list = client.answer(2).await.unwrap();
    let names: Vec<&str> = list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"read_thread"), "{names:?}");
    assert!(names.contains(&"list_events"), "{names:?}");
    assert!(!names.contains(&"organize_threads"), "read only: {names:?}");
    let read_only = &list["result"]["tools"].as_array().unwrap()[0]["annotations"];
    assert_eq!(read_only["readOnlyHint"], true);

    client
        .send(
            json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {
            "name": "read_thread", "arguments": {"thread": "thr_11"}}}),
        )
        .await;
    let read = client.answer(3).await.unwrap();
    assert_eq!(read["result"]["isError"], false, "{read}");
    client
        .send(
            json!({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {
            "name": "organize_threads", "arguments": {"threads": ["thr_11"], "action": "trash"}}}),
        )
        .await;
    let refused = client.answer(4).await.unwrap();
    assert_eq!(refused["result"]["isError"], true);
    assert!(agents.connected(agent.id));
    assert_eq!(
        hub.host.calls(),
        vec!["read 11"],
        "the refused trash reached nothing"
    );

    agents.new_key(agent.id).unwrap();
    assert_eq!(client.answer(5).await, None, "the connection ends at once");
    let (_, answer) = Client::hello(&path, &key).await;
    assert_eq!(answer, server::BAD_KEY, "the old key never connects again");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!agents.connected(agent.id));
}
