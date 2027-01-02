//! A model provider that is a local HTTP server: it answers the requests it is sent from a script, and keeps what it saw.
#![allow(dead_code)]

use std::collections::VecDeque;
use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use device_core::agent::{Anthropic, Config, Limits};
use serde_json::{json, Value};

use crate::http_mock::read_request;

pub const KEY: &str = "sk-test-secret-key";

/// What a GET of the models answers unless the test names another list: one model, `m1`.
const DEFAULT_LIST: &str = r#"{"data":[{"id":"m1","display_name":"Model One","name":"Model One","max_input_tokens":100000}]}"#;

pub enum Reply {
    /// A whole event stream, then the connection closes.
    Sse(String),
    Error(u16, &'static str),
    /// [`Reply::Error`] with headers of its own (`retry-after`, the providers' reset headers).
    ErrorWith(u16, &'static [(&'static str, &'static str)], &'static str),
    /// The head of a stream, then silence.
    Stall(String),
    /// A chunked stream that loses its connection in the middle of the body: one chunk, never the closing one.
    Cut(String),
    /// A keep-alive every 40 ms, for as long as the test runs.
    Drip,
    /// The request is taken and never answered.
    Silent,
    /// A stream that opens an event and never ends its line; the count is what the server managed to write.
    Endless(Arc<AtomicU64>),
    After(Duration, Box<Reply>),
}

pub struct Mock {
    pub url: String,
    pub posts: Arc<Mutex<Vec<Value>>>,
    /// The `x-api-key` of every request, in order.
    pub keys: Arc<Mutex<Vec<String>>>,
    pub stop: Arc<AtomicBool>,
}

impl Drop for Mock {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

pub fn respond(mut stream: TcpStream, reply: Reply, stop: &AtomicBool) {
    let head = |status: &str| {
        format!("HTTP/1.1 {status}\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n")
    };

    match reply {
        Reply::Sse(body) => {
            let _ = stream.write_all(format!("{}{body}", head("200 OK")).as_bytes());
        }
        Reply::Error(status, body) => {
            let _ = stream.write_all(
                format!(
                    "HTTP/1.1 {status} Error\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            );
        }
        Reply::ErrorWith(status, headers, body) => {
            let headers: String = headers
                .iter()
                .map(|(name, value)| format!("{name}: {value}\r\n"))
                .collect();

            let _ = stream.write_all(
                format!(
                    "HTTP/1.1 {status} Error\r\ncontent-type: application/json\r\n{headers}content-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            );
        }
        Reply::Cut(body) => {
            let _ = stream.write_all(
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n{:x}\r\n{body}\r\n",
                    body.len()
                )
                .as_bytes(),
            );
        }
        Reply::Stall(first) => {
            let _ = stream.write_all(format!("{}{first}", head("200 OK")).as_bytes());
            let _ = stream.flush();

            while !stop.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        Reply::Drip => {
            let _ = stream.write_all(head("200 OK").as_bytes());

            while !stop.load(Ordering::SeqCst) {
                if stream
                    .write_all(b"event: ping\ndata: {\"type\":\"ping\"}\n\n")
                    .is_err()
                {
                    break;
                }

                std::thread::sleep(Duration::from_millis(40));
            }
        }
        Reply::Silent => {
            while !stop.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        Reply::Endless(sent) => {
            let _ = stream.write_all(format!("{}data: ", head("200 OK")).as_bytes());

            let chunk = vec![b'a'; 1 << 20];

            // Until the agent stops reading and closes the connection: the write then fails.
            while !stop.load(Ordering::SeqCst) && stream.write_all(&chunk).is_ok() {
                sent.fetch_add(chunk.len() as u64, Ordering::SeqCst);
            }
        }
        Reply::After(pause, next) => {
            std::thread::sleep(pause);
            respond(stream, *next, stop);
        }
    }
}

impl Mock {
    /// POSTs are answered in order; a GET of a model list is answered with one model.
    pub fn start(replies: Vec<Reply>) -> Mock {
        let replies = Mutex::new(replies.into_iter().collect::<VecDeque<_>>());

        Mock::start_with(move |_| {
            replies.lock().unwrap().pop_front().unwrap_or(Reply::Error(
                500,
                r#"{"error":{"message":"the script is exhausted"}}"#,
            ))
        })
    }

    /// Every POST is answered by `answer`, which sees the request's body: a model whose reply depends on what it was sent.
    pub fn start_with(answer: impl Fn(&Value) -> Reply + Send + Sync + 'static) -> Mock {
        Mock::start_listing(answer, Some(DEFAULT_LIST))
    }

    /// [`Mock::start`] whose list of models is `list` (a provider's answer body): `{"data":[]}` is a list that arrived with no model in it.
    pub fn start_with_models(list: &'static str, replies: Vec<Reply>) -> Mock {
        let replies = Mutex::new(replies.into_iter().collect::<VecDeque<_>>());

        Mock::start_listing(
            move |_| {
                replies.lock().unwrap().pop_front().unwrap_or(Reply::Error(
                    500,
                    r#"{"error":{"message":"the script is exhausted"}}"#,
                ))
            },
            Some(list),
        )
    }

    /// [`Mock::start`] whose list of models is down (an error for every GET): a provider whose list did not arrive.
    pub fn start_unlisted(replies: Vec<Reply>) -> Mock {
        let replies = Mutex::new(replies.into_iter().collect::<VecDeque<_>>());

        Mock::start_listing(
            move |_| {
                replies.lock().unwrap().pop_front().unwrap_or(Reply::Error(
                    500,
                    r#"{"error":{"message":"the script is exhausted"}}"#,
                ))
            },
            None,
        )
    }

    /// `list` is the body of the answer to a GET of the models; `None` is a list that is down (an error for every GET).
    fn start_listing(
        answer: impl Fn(&Value) -> Reply + Send + Sync + 'static,
        list: Option<&'static str>,
    ) -> Mock {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let posts = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let answer = Arc::new(answer);
        let keys = Arc::new(Mutex::new(Vec::new()));
        let (seen, halt, used) = (Arc::clone(&posts), Arc::clone(&stop), Arc::clone(&keys));

        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (seen, answer, halt, used) = (
                    Arc::clone(&seen),
                    Arc::clone(&answer),
                    Arc::clone(&halt),
                    Arc::clone(&used),
                );

                std::thread::spawn(move || {
                    let request = read_request(&stream);

                    used.lock()
                        .unwrap()
                        .push(request.header("x-api-key").unwrap_or_default().to_owned());

                    if request.first_line.starts_with("GET") {
                        respond(
                            stream,
                            match list {
                                Some(list) => Reply::Error(200, list),
                                None => {
                                    Reply::Error(503, r#"{"error":{"message":"the list is down"}}"#)
                                }
                            },
                            &halt,
                        );

                        return;
                    }

                    // The answer is chosen, and the request recorded, under one lock: a script that counts what it accepted
                    // must see the requests one at a time.
                    let reply = {
                        let mut seen = seen.lock().unwrap();
                        let reply = answer(&request.body);

                        seen.push(request.body);
                        reply
                    };

                    respond(stream, reply, &halt);
                });
            }
        });

        Mock {
            url,
            posts,
            keys,
            stop,
        }
    }

    pub fn posts(&self) -> Vec<Value> {
        self.posts.lock().unwrap().clone()
    }
}

pub fn event(name: &str, data: Value) -> String {
    format!("event: {name}\ndata: {data}\n\n")
}

/// An Anthropic reply of text.
pub fn a_text(text: &str, stop: &str) -> Reply {
    Reply::Sse(
        event(
            "message_start",
            json!({ "type": "message_start", "message": { "usage": { "input_tokens": 10 } } }),
        ) + &event(
            "content_block_start",
            json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } }),
        ) + &event(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": text } }),
        ) + &event(
            "content_block_stop",
            json!({ "type": "content_block_stop", "index": 0 }),
        ) + &event(
            "message_delta",
            json!({ "type": "message_delta", "delta": { "stop_reason": stop }, "usage": { "output_tokens": 5 } }),
        ) + &event("message_stop", json!({ "type": "message_stop" })),
    )
}

/// An Anthropic reply of one tool call whose arguments arrive in two pieces.
pub fn a_tool(id: &str, name: &str, args: &str, stop: &str) -> Reply {
    let (head, tail) = args.split_at(args.len() / 2);

    Reply::Sse(
        event(
            "message_start",
            json!({ "type": "message_start", "message": { "usage": { "input_tokens": 10 } } }),
        ) + &event(
            "content_block_start",
            json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "tool_use", "id": id, "name": name } }),
        ) + &event(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "input_json_delta", "partial_json": head } }),
        ) + &event(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "input_json_delta", "partial_json": tail } }),
        ) + &event(
            "content_block_stop",
            json!({ "type": "content_block_stop", "index": 0 }),
        ) + &event(
            "message_delta",
            json!({ "type": "message_delta", "delta": { "stop_reason": stop }, "usage": { "output_tokens": 5 } }),
        ) + &event("message_stop", json!({ "type": "message_stop" })),
    )
}

/// An Anthropic reply of several tool calls, `(id, name, arguments)` each, in one message.
pub fn a_reply_of(calls: &[(String, &str, Value)]) -> Reply {
    let mut body = event(
        "message_start",
        json!({ "type": "message_start", "message": { "usage": { "input_tokens": 10 } } }),
    );

    for (index, (id, name, args)) in calls.iter().enumerate() {
        body += &event(
            "content_block_start",
            json!({ "type": "content_block_start", "index": index, "content_block": { "type": "tool_use", "id": id, "name": name } }),
        );
        body += &event(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": index, "delta": { "type": "input_json_delta", "partial_json": args.to_string() } }),
        );
        body += &event(
            "content_block_stop",
            json!({ "type": "content_block_stop", "index": index }),
        );
    }

    body += &event(
        "message_delta",
        json!({ "type": "message_delta", "delta": { "stop_reason": "tool_use" }, "usage": { "output_tokens": 5 } }),
    );
    body += &event("message_stop", json!({ "type": "message_stop" }));

    Reply::Sse(body)
}

/// An Anthropic reply that says nothing.
pub fn a_nothing() -> Reply {
    Reply::Sse(
        event(
            "message_start",
            json!({ "type": "message_start", "message": { "usage": { "input_tokens": 10 } } }),
        ) + &event(
            "message_delta",
            json!({ "type": "message_delta", "delta": { "stop_reason": "end_turn" }, "usage": { "output_tokens": 0 } }),
        ),
    )
}

pub fn the_start_of_a_reply() -> String {
    event(
        "message_start",
        json!({ "type": "message_start", "message": { "usage": { "input_tokens": 10 } } }),
    )
}

pub fn limits() -> Limits {
    Limits {
        connect: Duration::from_secs(2),
        read: Duration::from_secs(10),
        total: Duration::from_secs(30),
    }
}

pub fn config(mock: &Mock) -> Config {
    let mut config = Config::new(vec![Arc::new(
        Anthropic::new(&mock.url, KEY.into(), limits()).unwrap(),
    )]);

    config.backoff = Duration::from_millis(5);
    config
}

/// What the tools answered, as the model saw it in its last request: each result's text and whether it was an error.
pub fn tool_results(mock: &Mock) -> Vec<(String, bool)> {
    let posts = mock.posts();
    let last = posts.last().expect("a request");

    last["messages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|message| message["content"].as_array().cloned().unwrap_or_default())
        .filter(|block| block["type"] == "tool_result")
        .map(|block| {
            (
                block["content"].as_str().unwrap_or("").to_owned(),
                block["is_error"] == json!(true),
            )
        })
        .collect()
}

/// [`tool_results`] as one text.
pub fn tool_text(mock: &Mock) -> String {
    tool_results(mock)
        .into_iter()
        .map(|(text, _)| text)
        .collect::<Vec<_>>()
        .join("\n")
}
