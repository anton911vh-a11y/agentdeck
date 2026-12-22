fn external_url(raw: &str) -> Result<url::Url, String> {
    let url = url::Url::parse(raw).map_err(|e| e.to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return Err("Unsupported URL".into());
    }
    Ok(url)
}

pub fn open(raw: &str) -> Result<(), String> {
    open::that_detached(external_url(raw)?.as_str()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_web_urls_reach_system_opener() {
        for raw in ["https://", "file:///tmp/test", "about:blank", "relative/path"] {
            assert!(external_url(raw).is_err());
        }
        assert_eq!(external_url("https://example.test/a?b=c&d=e").unwrap().host_str(), Some("example.test"));
    }
}
