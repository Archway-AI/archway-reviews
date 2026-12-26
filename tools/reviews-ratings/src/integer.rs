use serde::{Deserialize, Deserializer, de::Error};
use serde_json::value::RawValue;

pub struct Count(pub i64);

impl<'de> Deserialize<'de> for Count {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let token = <&RawValue>::deserialize(d)?;
        integer(token.get())
            .map(Self)
            .ok_or_else(|| D::Error::custom("expected a nonnegative safe integer"))
    }
}

// Serde has already checked JSON syntax. Only decimal or exponential forms
// need a scale check before conversion, since floats can round away a fraction.
fn integer(token: &str) -> Option<i64> {
    const MAX: i64 = 9_007_199_254_740_991;
    if let Ok(n) = token.parse::<i64>() {
        return (0..=MAX).contains(&n).then_some(n);
    }
    let (mantissa, power) = token.split_once(['e', 'E']).unwrap_or((token, "0"));
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = whole
        .strip_prefix('-')
        .unwrap_or(whole)
        .bytes()
        .chain(fraction.bytes());
    let zeros = digits.rev().take_while(|&digit| digit == b'0').count();
    if zeros == whole.trim_start_matches('-').len() + fraction.len() {
        return Some(0);
    }
    if power.parse::<i64>().ok()? < fraction.len() as i64 - zeros as i64 {
        return None;
    }
    let n: f64 = token.parse().ok()?;
    (0.0..=MAX as f64).contains(&n).then_some(n as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_the_exact_scale_before_conversion() {
        for token in [
            "1e-400",
            "-1e-400",
            "1.0000000000000001",
            "9007199254740990.1",
            "1e999999999999999999999",
            "[]",
            "null",
            r#""0""#,
        ] {
            assert!(serde_json::from_str::<Count>(token).is_err(), "{token}");
        }
        for (token, expected) in [
            ("-0.00e-900", 0),
            ("1.0", 1),
            ("0.01e+3", 10),
            ("1000.00e-3", 1),
            ("90071992547409910e-1", 9_007_199_254_740_991),
        ] {
            assert_eq!(serde_json::from_str::<Count>(token).unwrap().0, expected);
        }
    }
}
