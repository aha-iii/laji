//! Vision 张数/字节预算。

use laji_core::{ContentPart, MediaLimits, MediaRejectReason, MediaRejection};

pub struct BudgetOutcome {
    pub parts: Vec<ContentPart>,
    pub rejections: Vec<MediaRejection>,
}

pub fn apply_image_budget(
    candidates: Vec<(String, ContentPart, u64)>,
    limits: &MediaLimits,
    max_images: usize,
) -> BudgetOutcome {
    let mut parts = Vec::new();
    let mut rejections = Vec::new();
    let mut total_bytes: u64 = 0;
    for (path, part, bytes) in candidates {
        if parts.len() >= max_images {
            rejections.push(MediaRejection {
                path: path.clone(),
                reason: MediaRejectReason::OverBudget,
                detail: format!("max {max_images} images per message"),
            });
            continue;
        }
        if bytes as usize > limits.max_bytes_per_image {
            rejections.push(MediaRejection {
                path,
                reason: MediaRejectReason::OverBytes,
                detail: format!("{bytes} bytes"),
            });
            continue;
        }
        if total_bytes + bytes > limits.max_total_image_bytes as u64 {
            rejections.push(MediaRejection {
                path,
                reason: MediaRejectReason::OverBudget,
                detail: "max_total_image_bytes exceeded".into(),
            });
            continue;
        }
        total_bytes += bytes;
        parts.push(part);
    }
    BudgetOutcome { parts, rejections }
}
