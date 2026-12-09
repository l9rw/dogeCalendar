use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarketInstrument {
    pub id: String,
    pub name_zh: String,
    pub name_en: String,
    pub group: String,
    pub kind: String,
    pub unit: String,
    pub source: String,
    pub delay_seconds: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarketQuote {
    pub price: f64,
    pub change: Option<f64>,
    pub change_percent: Option<f64>,
    pub as_of: i64,
    pub received_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct MarketItem {
    pub instrument: MarketInstrument,
    pub quote: Option<MarketQuote>,
    pub stale: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MarketSnapshot {
    pub items: Vec<MarketItem>,
    pub network_enabled: bool,
}

pub fn presets() -> Vec<MarketInstrument> {
    [
        (
            "sh000001",
            "上证指数",
            "SSE Composite",
            "cn",
            "index",
            "points",
        ),
        (
            "sz399001",
            "深证成指",
            "SZSE Component",
            "cn",
            "index",
            "points",
        ),
        ("sh000300", "沪深300", "CSI 300", "cn", "index", "points"),
        ("hkHSI", "恒生指数", "Hang Seng", "hk", "index", "points"),
        (
            "hkHSTECH",
            "恒生科技",
            "Hang Seng TECH",
            "hk",
            "index",
            "points",
        ),
        ("us.INX", "标普500", "S&P 500", "us", "index", "points"),
        (
            "us.IXIC",
            "纳斯达克",
            "Nasdaq Composite",
            "us",
            "index",
            "points",
        ),
        ("us.DJI", "道琼斯", "Dow Jones", "us", "index", "points"),
        (
            "GOLD",
            "现货黄金",
            "Spot Gold",
            "macro",
            "commodity",
            "USD/oz",
        ),
        (
            "WTI",
            "WTI原油连续",
            "WTI Crude Continuous",
            "macro",
            "commodity",
            "USD/bbl",
        ),
        (
            "US10Y",
            "美国10年期国债收益率",
            "US 10-Year Treasury Yield",
            "macro",
            "yield",
            "%",
        ),
        (
            "USDCNY",
            "美元/在岸人民币",
            "USD/CNY Onshore",
            "macro",
            "fx",
            "CNY/USD",
        ),
        ("sz399006", "创业板指", "ChiNext", "cn", "index", "points"),
        ("bj899050", "北证50", "BSE 50", "cn", "index", "points"),
        (
            "hkHSCEI",
            "恒生国企",
            "Hang Seng China Enterprises",
            "hk",
            "index",
            "points",
        ),
        (
            "GOLD_FUTURES",
            "纽约黄金连续",
            "NY Gold Continuous",
            "macro",
            "commodity",
            "USD/oz",
        ),
        (
            "USDCNH",
            "美元/离岸人民币",
            "USD/CNH Offshore",
            "macro",
            "fx",
            "CNH/USD",
        ),
    ]
    .into_iter()
    .map(|(id, zh, en, group, kind, unit)| MarketInstrument {
        id: id.into(),
        name_zh: zh.into(),
        name_en: en.into(),
        group: group.into(),
        kind: kind.into(),
        unit: unit.into(),
        source: if id == "US10Y" {
            "Eastmoney"
        } else if group == "macro" {
            "Sina"
        } else {
            "Tencent"
        }
        .into(),
        // Public feeds do not promise real-time service; only HK has a known delay.
        delay_seconds: if group == "hk" { Some(900) } else { None },
    })
    .collect()
}

pub fn default_watchlist() -> Vec<String> {
    presets().into_iter().take(12).map(|item| item.id).collect()
}

pub fn instrument(id: &str) -> Result<MarketInstrument, String> {
    if let Some(item) = presets().into_iter().find(|item| item.id == id) {
        return Ok(item);
    }
    let (group, unit) = if ["sh", "sz", "bj"].iter().any(|p| {
        id.strip_prefix(p)
            .is_some_and(|s| s.len() == 6 && s.bytes().all(|b| b.is_ascii_digit()))
    }) {
        ("cn", "CNY")
    } else if id
        .strip_prefix("hk")
        .is_some_and(|s| s.len() == 5 && s.bytes().all(|b| b.is_ascii_digit()))
    {
        ("hk", "HKD")
    } else if id.strip_prefix("us").is_some_and(valid_us_ticker) {
        ("us", "USD")
    } else {
        return Err("invalid_symbol".into());
    };
    Ok(MarketInstrument {
        id: id.into(),
        name_zh: id.into(),
        name_en: id.into(),
        group: group.into(),
        kind: "stock".into(),
        unit: unit.into(),
        source: "Tencent".into(),
        delay_seconds: if group == "hk" { Some(900) } else { None },
    })
}

fn valid_us_ticker(s: &str) -> bool {
    if s.len() > 15 || !s.as_bytes().first().is_some_and(u8::is_ascii_uppercase) {
        return false;
    }
    let mut parts = s.split('.');
    let valid = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    };
    valid(parts.next().unwrap_or_default())
        && parts.next().is_none_or(valid)
        && parts.next().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_ids_and_metadata() {
        for id in [
            "sh600519", "sz000001", "bj430047", "hk00700", "usAAPL", "usBRK.B",
        ] {
            assert!(instrument(id).is_ok(), "{id}");
        }
        for id in [
            "",
            "SH600519",
            "hk700",
            "us1A",
            "usaapl",
            "usA..B",
            "usA.",
            "usA.B.C",
            "usA/B",
            "sh000001,usAAPL",
            "https://evil",
            "usABCDEFGHIJKLMNOP",
        ] {
            assert!(instrument(id).is_err(), "{id}");
        }
        assert_eq!(default_watchlist().len(), 12);
        assert_eq!(instrument("WTI").unwrap().unit, "USD/bbl");
        assert_eq!(instrument("USDCNH").unwrap().unit, "CNH/USD");
        assert_eq!(instrument("US10Y").unwrap().unit, "%");
    }
    #[test]
    fn migration_preserves_empty_list() {
        let missing: crate::domain::StoreData = serde_json::from_str("{}").unwrap();
        assert_eq!(missing.market_watchlist, default_watchlist());
        let empty: crate::domain::StoreData =
            serde_json::from_str(r#"{"market_watchlist":[]}"#).unwrap();
        assert!(empty.market_watchlist.is_empty());
    }
}
