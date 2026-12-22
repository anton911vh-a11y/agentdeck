use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPort {
    pub port: u16,
    pub process: String,
    pub pid: Option<u32>,
    pub address: String,
    pub preview_url: String,
    pub allowed: bool,
}

pub fn is_valid_preview_port(port: u16) -> bool {
    port >= 1024
}

/// Parses `lsof -nP -iTCP -sTCP:LISTEN` output into unique user-space listening ports (>= 1024).
pub fn parse_lsof_listen(output: &str, allowed_ports: &[u16]) -> Vec<ListeningPort> {
    let mut by_port: BTreeMap<u16, ListeningPort> = BTreeMap::new();
    for (idx, line) in output.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || (idx == 0 && trimmed.starts_with("COMMAND")) {
            continue;
        }
        let cols: Vec<&str> = trimmed.split_whitespace().collect();
        if cols.len() < 9 {
            continue;
        }
        let process = cols[0].to_string();
        let pid = cols[1].parse::<u32>().ok();
        // Find token ending with (LISTEN) or right before (LISTEN), e.g. `127.0.0.1:3000 (LISTEN)` or `*:5173`
        let addr_token = if cols.last().copied() == Some("(LISTEN)") && cols.len() >= 2 {
            cols[cols.len() - 2]
        } else {
            cols[8]
        };
        let Some(colon_idx) = addr_token.rfind(':') else {
            continue;
        };
        let host_part = &addr_token[..colon_idx];
        let port_part = &addr_token[colon_idx + 1..];
        let Ok(port) = port_part.parse::<u16>() else {
            continue;
        };
        if !is_valid_preview_port(port) {
            continue;
        }
        // Only expose wildcard or loopback listeners suitable for localhost preview.
        let is_local_or_any = host_part == "*"
            || host_part == "127.0.0.1"
            || host_part == "[::1]"
            || host_part == "::1"
            || host_part == "0.0.0.0"
            || host_part == "[::]";
        if !is_local_or_any {
            continue;
        }
        by_port.entry(port).or_insert_with(|| ListeningPort {
            port,
            process,
            pid,
            address: addr_token.to_string(),
            preview_url: format!("http://localhost:{port}"),
            allowed: allowed_ports.contains(&port),
        });
    }
    by_port.into_values().collect()
}

/// Fallback for minimal Linux containers without `lsof`: parses `/proc/net/tcp` (`st == 0A` LISTEN).
#[cfg(target_os = "linux")]
fn parse_proc_net_tcp(content: &str, allowed_ports: &[u16]) -> Vec<ListeningPort> {
    let mut by_port: BTreeMap<u16, ListeningPort> = BTreeMap::new();
    for line in content.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 || cols[3] != "0A" {
            continue;
        }
        let Some((_, hex_port)) = cols[1].split_once(':') else {
            continue;
        };
        let Ok(port) = u16::from_str_radix(hex_port, 16) else {
            continue;
        };
        if !is_valid_preview_port(port) {
            continue;
        }
        by_port.entry(port).or_insert_with(|| ListeningPort {
            port,
            process: "listen".to_string(),
            pid: None,
            address: format!("127.0.0.1:{port}"),
            preview_url: format!("http://localhost:{port}"),
            allowed: allowed_ports.contains(&port),
        });
    }
    by_port.into_values().collect()
}

pub async fn discover_listening_ports(allowed_ports: &[u16]) -> Vec<ListeningPort> {
    #[cfg(unix)]
    {
        let uid = Command::new("id").arg("-u").output().await.ok().and_then(|o| {
            String::from_utf8_lossy(&o.stdout).trim().parse::<u32>().ok()
        });
        let mut cmd = Command::new("lsof");
        cmd.args(["-nP", "-iTCP", "-sTCP:LISTEN"]);
        if let Some(u) = uid {
            cmd.args(["-a", "-u", &u.to_string()]);
        }
        if let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(3), cmd.output()).await {
            if out.status.success() || !out.stdout.is_empty() {
                let text = String::from_utf8_lossy(&out.stdout);
                let parsed = parse_lsof_listen(&text, allowed_ports);
                if !parsed.is_empty() {
                    return parsed;
                }
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(raw) = std::fs::read_to_string("/proc/net/tcp") {
            let parsed = parse_proc_net_tcp(&raw, allowed_ports);
            if !parsed.is_empty() {
                return parsed;
            }
        }
    }
    // Fallback probe for common dev server ports so Windows / minimal hosts still work out of the box.
    const COMMON_PORTS: &[u16] = &[3000, 3001, 4173, 4200, 5000, 5173, 5174, 8000, 8080, 8787, 8888];
    let mut found = Vec::new();
    for &port in COMMON_PORTS {
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        if TcpStream::connect_timeout(&addr, Duration::from_millis(25)).is_ok() {
            found.push(ListeningPort {
                port,
                process: "dev-server".to_string(),
                pid: None,
                address: format!("127.0.0.1:{port}"),
                preview_url: format!("http://localhost:{port}"),
                allowed: allowed_ports.contains(&port),
            });
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_lsof_and_filters_privileged_or_external_ports() {
        let sample = "\
COMMAND   PID   USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
node    12345  anton   22u  IPv4 0x123456789      0t0  TCP 127.0.0.1:3000 (LISTEN)
vite    12346  anton   23u  IPv6 0x12345678a      0t0  TCP [::1]:5173 (LISTEN)
nginx     111   root    6u  IPv4 0x12345678b      0t0  TCP *:80 (LISTEN)
python  12348  anton   10u  IPv4 0x12345678c      0t0  TCP 192.168.1.50:9000 (LISTEN)
cargo   12349  anton   11u  IPv4 0x12345678d      0t0  TCP *:8080 (LISTEN)
";
        let list = parse_lsof_listen(sample, &[5173]);
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].port, 3000);
        assert_eq!(list[0].process, "node");
        assert!(!list[0].allowed);
        assert_eq!(list[1].port, 5173);
        assert!(list[1].allowed);
        assert_eq!(list[2].port, 8080);
    }
}
