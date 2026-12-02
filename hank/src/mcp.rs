//! MCP server over stdio (newline-delimited JSON-RPC 2.0). Every Hank verb is a tool named
//! `hank_<verb>`; screenshots come back as image content.

use crate::ops::{verb_schema, Hank, VERBS};
use crate::util::base64;
use serde_json::{json, Value};
use std::io::{BufRead, Write};

fn reply(id: &Value, result: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"result":result})
}
fn error(id: &Value, code: i64, msg: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":msg}})
}

pub fn handle(h: &Hank, req: &Value) -> Option<Value> {
    let id = &req["id"];
    let method = req["method"].as_str().unwrap_or("");
    if id.is_null() {
        return None; // notifications get no response
    }
    Some(match method {
        "initialize" => reply(id, json!({
            "protocolVersion": req["params"]["protocolVersion"].as_str().unwrap_or("2024-11-05"),
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "hank", "version": env!("CARGO_PKG_VERSION")},
            "instructions": "Drive real devices, simulators, emulators and browsers. Start with hank_devices, boot what you need, then prefer hank_tree over screenshots to find tap targets."
        })),
        "ping" => reply(id, json!({})),
        "tools/list" => {
            let tools: Vec<Value> = VERBS.iter().map(|v| json!({"name": format!("hank_{}", v.name), "description": v.desc, "inputSchema": verb_schema(v)})).collect();
            reply(id, json!({"tools": tools}))
        }
        "tools/call" => {
            let name = req["params"]["name"].as_str().unwrap_or("");
            let args = &req["params"]["arguments"];
            let Some(verb) = name.strip_prefix("hank_").filter(|v| VERBS.iter().any(|x| x.name == *v)) else {
                return Some(error(id, -32602, &format!("unknown tool `{name}`")));
            };
            match h.exec(verb, if args.is_object() { args } else { &Value::Null }) {
                Ok(r) => {
                    let mut content = Vec::new();
                    if !r.text.is_empty() {
                        content.push(json!({"type":"text","text":r.text}));
                    }
                    if let Some(png) = r.png {
                        content.push(json!({"type":"image","data":base64(&png),"mimeType":"image/png"}));
                    }
                    reply(id, json!({"content": content, "isError": false}))
                }
                Err(e) => reply(id, json!({"content":[{"type":"text","text":e.to_string()}],"isError":true})),
            }
        }
        _ => error(id, -32601, &format!("method not found: {method}")),
    })
}

pub fn serve() {
    let h = Hank::new();
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines().map_while(|l| l.ok()) {
        if line.trim().is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<Value>(&line) {
            Ok(req) => handle(&h, &req),
            Err(_) => Some(error(&Value::Null, -32700, "parse error")),
        };
        if let Some(r) = resp {
            let _ = writeln!(out, "{r}");
            let _ = out.flush();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lists_every_verb_and_rejects_unknown() {
        let h = Hank::new();
        let r = handle(&h, &json!({"jsonrpc":"2.0","id":1,"method":"tools/list"})).unwrap();
        assert_eq!(r["result"]["tools"].as_array().unwrap().len(), VERBS.len());
        let bad = handle(&h, &json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"hank_nope"}})).unwrap();
        assert!(bad["error"].is_object());
        assert!(handle(&h, &json!({"jsonrpc":"2.0","method":"notifications/initialized"})).is_none());
    }
    #[test]
    fn tool_errors_are_results_not_protocol_errors() {
        let h = Hank::new();
        let r = handle(&h, &json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"hank_tap","arguments":{"device":"web:chrome","x":1,"y":1}}})).unwrap();
        assert_eq!(r["result"]["isError"], true);
    }
}
