/// 指数衰减：half_life_days 半衰期。
pub fn apply_decay(base_weight: f32, age_days: f32, half_life_days: f32) -> f32 {
    if half_life_days <= 0.0 || age_days <= 0.0 {
        return base_weight;
    }
    let lambda = std::f32::consts::LN_2 / half_life_days;
    base_weight * (-lambda * age_days).exp()
}

/// 被 supersede 的链上条目抑制系数。
pub fn inhibit_superseded_chain(has_active_superseder: bool) -> f32 {
    if has_active_superseder {
        0.15
    } else {
        1.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weight_halves_each_half_life() {
        assert!((apply_decay(1.0, 30.0, 30.0) - 0.5).abs() < 1e-4);
        assert!((apply_decay(1.0, 60.0, 30.0) - 0.25).abs() < 1e-4);
    }

    #[test]
    fn non_positive_age_or_half_life_is_a_noop() {
        assert_eq!(apply_decay(0.8, 0.0, 30.0), 0.8);
        assert_eq!(apply_decay(0.8, 10.0, 0.0), 0.8);
        assert_eq!(apply_decay(0.8, -5.0, 30.0), 0.8);
    }

    #[test]
    fn superseded_chain_is_suppressed_to_fifteen_percent() {
        assert_eq!(inhibit_superseded_chain(true), 0.15);
        assert_eq!(inhibit_superseded_chain(false), 1.0);
    }
}
