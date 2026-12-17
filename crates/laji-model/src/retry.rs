//! 厂商错误分类与退避。

use std::time::Duration;

use laji_core::{AgentError, RetryClasses};

/// 建流前最多尝试次数（含首次）：指数退避下总计约 25–30s，足以扛过短时断网、代理切换和网关 5xx/429 抖动。
pub const MAX_ATTEMPTS: u32 = 6;
/// 首次重试的基础等待；之后按 2 的幂增长并加抖动。
pub const RETRY_BASE: Duration = Duration::from_millis(800);
const RETRY_MAX: Duration = Duration::from_secs(20);

/// 哪些失败类别重试；来源 `[model.routing].retry_on`。同一分类也决定 `ModelRetryable`
/// （回退触发条件），保证「HTTP 层重试」与「profile 回退」对失败的判断一致。
#[derive(Debug, Clone, Copy)]
pub struct RetryPolicy {
    pub classes: RetryClasses,
    /// 含首次；默认 [`MAX_ATTEMPTS`]。
    pub max_attempts: u32,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self::from_classes(RetryClasses::default())
    }
}

impl RetryPolicy {
    pub fn from_classes(classes: RetryClasses) -> Self {
        Self {
            classes,
            max_attempts: MAX_ATTEMPTS,
        }
    }

    pub fn is_retryable(&self, e: &ProviderError) -> bool {
        match e {
            ProviderError::Transport(_) => self.classes.timeout,
            ProviderError::Http { status, .. } => {
                if *status == 429 || *status == 408 {
                    self.classes.rate_limit
                } else {
                    (500..=599).contains(status) && self.classes.server_error
                }
            }
            ProviderError::Request(_) => false,
        }
    }
}

/// 拿到 SSE 流之前的失败。
#[derive(Debug)]
pub enum ProviderError {
    /// 建连 / DNS / TLS / 超时。
    Transport(String),
    /// 非 2xx；`retry_after` 来自 `Retry-After` 头（秒）。
    Http {
        status: u16,
        body: String,
        retry_after: Option<u64>,
    },
    /// 本地构造请求失败（序列化等），不重试。
    Request(String),
}

impl ProviderError {
    /// 默认策略下是否可重试（等价于 `RetryPolicy::default().is_retryable`）。
    pub fn is_retryable(&self) -> bool {
        RetryPolicy::default().is_retryable(self)
    }

    pub fn retry_after(&self) -> Option<Duration> {
        match self {
            ProviderError::Http {
                retry_after: Some(s),
                ..
            } => Some(Duration::from_secs(*s)),
            _ => None,
        }
    }

    /// `retryable = true` → `AgentError::ModelRetryable`（Loop 可切换回退 profile）。
    pub fn into_agent_error(self, attempts: u32, retryable: bool) -> AgentError {
        let suffix = if attempts > 1 {
            format!(" (after {attempts} attempts)")
        } else {
            String::new()
        };
        let msg = match self {
            ProviderError::Transport(m) => format!("transport: {m}{suffix}"),
            ProviderError::Http { status, body, .. } => {
                let body: String = body.chars().take(600).collect();
                format!("http {status}: {body}{suffix}")
            }
            ProviderError::Request(m) => format!("request: {m}"),
        };
        if retryable {
            AgentError::ModelRetryable(msg)
        } else {
            AgentError::Model(msg)
        }
    }
}

impl std::fmt::Display for ProviderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ProviderError::Transport(m) => write!(f, "transport: {m}"),
            ProviderError::Http { status, .. } => write!(f, "http {status}"),
            ProviderError::Request(m) => write!(f, "request: {m}"),
        }
    }
}

/// `Retry-After` 优先；否则 `base * 2^(attempt-1)` 加最多 25% 抖动，封顶 [`RETRY_MAX`]。
pub fn backoff(attempt: u32, retry_after: Option<Duration>) -> Duration {
    if let Some(ra) = retry_after {
        return ra.min(RETRY_MAX);
    }
    let exp = RETRY_BASE.saturating_mul(1u32 << attempt.saturating_sub(1).min(6));
    let jitter_num = (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0)
        % 250) as u64;
    let jitter = exp.mul_f64(jitter_num as f64 / 1000.0);
    (exp + jitter).min(RETRY_MAX)
}

/// 把 reqwest 响应转成 [`ProviderError::Http`]（读取 body 与 Retry-After）。
pub async fn http_error(resp: reqwest::Response) -> ProviderError {
    let status = resp.status().as_u16();
    let retry_after = resp
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());
    let body = resp.text().await.unwrap_or_default();
    ProviderError::Http {
        status,
        body,
        retry_after,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn http(status: u16) -> ProviderError {
        ProviderError::Http {
            status,
            body: String::new(),
            retry_after: None,
        }
    }

    #[test]
    fn classification() {
        assert!(ProviderError::Transport("x".into()).is_retryable());
        assert!(http(429).is_retryable());
        assert!(http(503).is_retryable());
        assert!(!http(401).is_retryable());
        assert!(!ProviderError::Request("bad".into()).is_retryable());
    }

    #[test]
    fn policy_classes_narrow_retryable_set_and_map_to_retryable_error() {
        let only_429 = RetryPolicy::from_classes(RetryClasses {
            rate_limit: true,
            server_error: false,
            timeout: false,
        });
        assert!(only_429.is_retryable(&http(429)));
        assert!(!only_429.is_retryable(&http(503)));
        assert!(!only_429.is_retryable(&ProviderError::Transport("t".into())));

        assert!(matches!(
            http(429).into_agent_error(3, true),
            AgentError::ModelRetryable(m) if m.contains("http 429") && m.contains("after 3 attempts")
        ));
        assert!(matches!(
            http(401).into_agent_error(1, false),
            AgentError::Model(m) if m == "http 401: "
        ));
    }

    #[test]
    fn backoff_grows_and_caps() {
        let a = backoff(1, None);
        let b = backoff(2, None);
        assert!(a >= RETRY_BASE && a < RETRY_BASE * 2);
        assert!(b >= RETRY_BASE * 2);
        assert_eq!(backoff(9, None), RETRY_MAX);
        assert_eq!(
            backoff(1, Some(Duration::from_secs(3))),
            Duration::from_secs(3)
        );
    }
}
