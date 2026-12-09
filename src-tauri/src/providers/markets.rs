use std::collections::HashMap;

use crate::domain::markets::{MarketInstrument, MarketItem, MarketQuote};
use chrono::{NaiveDateTime, TimeZone};
use chrono_tz::Tz;

const UNAVAILABLE: &str = "unavailable";

fn number(value: &str) -> Option<f64> {
    value.trim().parse::<f64>().ok().filter(|n| n.is_finite())
}

fn timestamp(value: &str, format: &str, zone: Tz) -> Option<i64> {
    zone.from_local_datetime(&NaiveDateTime::parse_from_str(value, format).ok()?)
        .single()
        .map(|date| date.timestamp())
        .filter(|time| *time > 0)
}

fn assignment<'a>(text: &'a str, variable: &str) -> Option<&'a str> {
    let prefix = format!("{variable}=\"");
    text.split(';')
        .find_map(|line| line.trim().strip_prefix(&prefix)?.strip_suffix('"'))
}

fn quote(price: f64, previous: Option<f64>, as_of: i64, received_at: i64) -> Option<MarketQuote> {
    if as_of > received_at + 300 {
        return None;
    }
    let change = previous.map(|p| price - p).filter(|n| n.is_finite());
    let change_percent = previous
        .filter(|p| *p != 0.0)
        .and_then(|p| change.map(|delta| delta / p.abs() * 100.0))
        .filter(|n| n.is_finite());
    Some(MarketQuote {
        price,
        change,
        change_percent,
        as_of,
        received_at,
    })
}

fn valid_name(value: &str) -> bool {
    !value.trim().is_empty() && value.chars().count() <= 100 && !value.chars().any(char::is_control)
}

fn tencent(text: &str, instrument: &MarketInstrument, now: i64) -> Option<MarketItem> {
    let data = assignment(text, &format!("v_{}", instrument.id))?;
    let fields: Vec<_> = data.split('~').collect();
    let price = number(fields.get(3)?)?;
    if price <= 0.0 {
        return None;
    }
    let (format, zone) = match instrument.group.as_str() {
        "us" => ("%Y-%m-%d %H:%M:%S", chrono_tz::America::New_York),
        "hk" => ("%Y/%m/%d %H:%M:%S", chrono_tz::Asia::Hong_Kong),
        _ => ("%Y%m%d%H%M%S", chrono_tz::Asia::Shanghai),
    };
    let as_of = timestamp(fields.get(30)?, format, zone)?;
    let mut result = quote(price, number(fields.get(4)?), as_of, now)?;
    // Tencent supplies the exchange's change fields directly (including rounding).
    result.change = fields.get(31).and_then(|v| number(v));
    result.change_percent = fields.get(32).and_then(|v| number(v));
    let mut instrument = instrument.clone();
    if instrument.kind == "stock" {
        if let Some(name) = fields.get(1).filter(|name| valid_name(name)) {
            instrument.name_zh = name.trim().into();
        }
        if matches!(instrument.group.as_str(), "us" | "hk") {
            if let Some(name) = fields.get(46).filter(|name| valid_name(name)) {
                instrument.name_en = name.trim().into();
            }
        }
    }
    Some(MarketItem {
        instrument,
        quote: Some(result),
        stale: false,
        error: None,
    })
}

fn sina_symbol(id: &str) -> Option<&'static str> {
    match id {
        "GOLD" => Some("hf_XAU"),
        "GOLD_FUTURES" => Some("hf_GC"),
        "WTI" => Some("hf_CL"),
        "USDCNY" => Some("fx_susdcny"),
        "USDCNH" => Some("fx_susdcnh"),
        _ => None,
    }
}

fn sina(text: &str, instrument: &MarketInstrument, now: i64) -> Option<MarketItem> {
    let data = assignment(
        text,
        &format!("var hq_str_{}", sina_symbol(&instrument.id)?),
    )?;
    let fields: Vec<_> = data.split(',').collect();
    let (price, previous, date, time) = if instrument.kind == "fx" {
        (
            number(fields.get(8)?)?,
            number(fields.get(3)?),
            *fields.get(17)?,
            *fields.first()?,
        )
    } else {
        (
            number(fields.first()?)?,
            number(fields.get(7)?),
            *fields.get(12)?,
            *fields.get(6)?,
        )
    };
    if price <= 0.0 && instrument.id != "WTI" {
        return None;
    }
    let as_of = timestamp(
        &format!("{date} {time}"),
        "%Y-%m-%d %H:%M:%S",
        chrono_tz::Asia::Shanghai,
    )?;
    let result = quote(price, previous, as_of, now)?;
    Some(MarketItem {
        instrument: instrument.clone(),
        quote: Some(result),
        stale: false,
        error: None,
    })
}

fn eastmoney(text: &str, instrument: &MarketInstrument, now: i64) -> Option<MarketItem> {
    let root: serde_json::Value = serde_json::from_str(text).ok()?;
    if root.get("rc")?.as_i64()? != 0 {
        return None;
    }
    let data = root.get("data")?;
    if data.get("f57")?.as_str()? != "US10Y" {
        return None;
    }
    let price = data.get("f43")?.as_f64().filter(|n| n.is_finite())?;
    let previous = data
        .get("f60")
        .and_then(serde_json::Value::as_f64)
        .filter(|n| n.is_finite());
    let as_of = data.get("f86")?.as_i64().filter(|time| *time > 0)?;
    let result = quote(price, previous, as_of, now)?;
    Some(MarketItem {
        instrument: instrument.clone(),
        quote: Some(result),
        stale: false,
        error: None,
    })
}

async fn fetch_source(
    client: &reqwest::Client,
    instruments: Vec<MarketInstrument>,
    source: &str,
) -> HashMap<String, MarketItem> {
    if instruments.is_empty() {
        return HashMap::new();
    }
    let url = match source {
        "Tencent" => format!("https://qt.gtimg.cn/q={}", instruments.iter().map(|item| item.id.as_str()).collect::<Vec<_>>().join(",")),
        "Sina" => format!("https://hq.sinajs.cn/list={}", instruments.iter().filter_map(|item| sina_symbol(&item.id)).collect::<Vec<_>>().join(",")),
        _ => "https://push2.eastmoney.com/api/qt/stock/get?secid=171.US10Y&fltt=2&fields=f43,f57,f60,f86,f169,f170".into(),
    };
    let response = async {
        let mut response = client
            .get(url)
            .header(reqwest::header::REFERER, "https://finance.sina.com.cn")
            .timeout(std::time::Duration::from_secs(10))
            .send()
            .await
            .map_err(|_| UNAVAILABLE)?
            .error_for_status()
            .map_err(|_| UNAVAILABLE)?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| UNAVAILABLE)? {
            if bytes.len() + chunk.len() > 256 * 1024 {
                return Err(UNAVAILABLE);
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok::<_, &str>(bytes)
    }
    .await;
    let Ok(bytes) = response else {
        return HashMap::new();
    };
    let encoding = match source {
        "Sina" => encoding_rs::GB18030,
        "Tencent" => encoding_rs::GBK,
        _ => encoding_rs::UTF_8,
    };
    let (text, _, errors) = encoding.decode(&bytes);
    if errors {
        return HashMap::new();
    }
    let now = chrono::Utc::now().timestamp();
    instruments
        .into_iter()
        .filter_map(|instrument| {
            let item = match source {
                "Tencent" => tencent(&text, &instrument, now),
                "Sina" => sina(&text, &instrument, now),
                _ => eastmoney(&text, &instrument, now),
            }?;
            Some((instrument.id, item))
        })
        .collect()
}

/// At most three bounded requests, with no per-symbol fan-out or arbitrary URLs.
pub async fn fetch(
    client: &reqwest::Client,
    instruments: Vec<MarketInstrument>,
) -> HashMap<String, MarketItem> {
    let select = |source: &str| {
        instruments
            .iter()
            .filter(|item| item.source == source)
            .cloned()
            .collect()
    };
    let (mut tencent, sina, treasury) = tokio::join!(
        fetch_source(client, select("Tencent"), "Tencent"),
        fetch_source(client, select("Sina"), "Sina"),
        fetch_source(client, select("Eastmoney"), "Eastmoney"),
    );
    tencent.extend(sina);
    tencent.extend(treasury);
    tencent
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::markets::instrument;
    const NOW: i64 = 1796800000;
    fn fixture(id: &str, time: &str, price: &str) -> String {
        let mut fields = vec![""; 47];
        fields[1] = "Company";
        fields[3] = price;
        fields[4] = "100";
        fields[30] = time;
        fields[31] = "2";
        fields[32] = "2";
        fields[46] = "English name";
        format!("v_{id}=\"{}\";", fields.join("~"))
    }
    #[test]
    fn tencent_formats_timezones_and_names() {
        for (id, date) in [
            ("sh600519", "20261209150000"),
            ("hk00700", "2026/12/09 15:00:00"),
            ("usAAPL", "2026-12-09 02:00:00"),
        ] {
            let item = tencent(&fixture(id, date, "102"), &instrument(id).unwrap(), NOW).unwrap();
            assert_eq!(item.quote.unwrap().as_of, 1796799600);
            assert_eq!(item.instrument.name_zh, "Company");
            if id == "sh600519" {
                assert_eq!(item.instrument.name_en, id);
            }
        }
        let item = tencent(
            &fixture("sh000001", "20261209150000", "3000"),
            &instrument("sh000001").unwrap(),
            NOW,
        )
        .unwrap();
        assert_eq!(item.instrument.name_en, "SSE Composite");
        let summer = timestamp(
            "2026-07-01 09:30:00",
            "%Y-%m-%d %H:%M:%S",
            chrono_tz::America::New_York,
        )
        .unwrap();
        assert_eq!(
            chrono::DateTime::from_timestamp(summer, 0)
                .unwrap()
                .format("%H:%M")
                .to_string(),
            "13:30"
        );
        assert!(timestamp(
            "2026-11-01 01:30:00",
            "%Y-%m-%d %H:%M:%S",
            chrono_tz::America::New_York
        )
        .is_none());
    }
    #[test]
    fn malformed_null_nonfinite_zero_quotes_are_rejected() {
        let item = instrument("usAAPL").unwrap();
        for price in ["", "NaN", "inf", "null", "0", "-1"] {
            assert!(
                tencent(&fixture("usAAPL", "2026-12-09 02:00:00", price), &item, NOW).is_none()
            );
        }
        for payload in [
            "",
            "v_pv_none_match=\"1\";",
            "v_usAAPL=\"\";",
            "<html>error</html>",
        ] {
            assert!(tencent(payload, &item, NOW).is_none());
        }
        assert!(tencent(&fixture("usAAPL", "not a date", "1"), &item, NOW).is_none());
        assert!(tencent(&fixture("usAAPL", "2026-12-10 02:00:00", "1"), &item, NOW).is_none());
        let text = fixture("usAAPL", "2026-12-09 02:00:00", "1").replace("~2~2~", "~NaN~null~");
        let quote = tencent(&text, &item, NOW).unwrap().quote.unwrap();
        assert!(quote.change.is_none() && quote.change_percent.is_none());
    }
    #[test]
    fn sina_spot_continuous_and_fx_fields() {
        for id in ["GOLD", "GOLD_FUTURES", "WTI"] {
            let mut fields = vec![""; 14];
            fields[0] = if id == "WTI" { "-37" } else { "2000" };
            fields[6] = "15:00:00";
            fields[7] = "100";
            fields[12] = "2026-12-09";
            fields[13] = "Name";
            let payload = format!(
                "var hq_str_{}=\"{}\";",
                sina_symbol(id).unwrap(),
                fields.join(",")
            );
            let quote = sina(&payload, &instrument(id).unwrap(), NOW)
                .unwrap()
                .quote
                .unwrap();
            assert_eq!(quote.as_of, 1796799600);
            assert_eq!(quote.change, Some(quote.price - 100.0));
        }
        let payload = "var hq_str_fx_susdcny=\"15:00:00,999,999,7.0,,,,,7.1,,,,,,,,,2026-12-09\";";
        let result = sina(payload, &instrument("USDCNY").unwrap(), NOW)
            .unwrap()
            .quote
            .unwrap();
        assert_eq!(result.price, 7.1);
        assert!((result.change.unwrap() - 0.1).abs() < 1e-10);
        assert!(quote(1.0, Some(0.0), 100, NOW)
            .unwrap()
            .change_percent
            .is_none());
        assert!(sina(
            &payload.replace("7.1", "0"),
            &instrument("USDCNY").unwrap(),
            NOW
        )
        .is_none());
    }
    #[test]
    fn treasury_percent_is_not_rescaled_and_requires_identity_time() {
        let text = r#"{"rc":0,"data":{"f43":4.9895,"f57":"US10Y","f60":5.0278,"f86":1796799668}}"#;
        let item = instrument("US10Y").unwrap();
        let value = eastmoney(text, &item, NOW).unwrap().quote.unwrap();
        assert_eq!(value.price, 4.9895);
        assert!((value.change.unwrap() + 0.0383).abs() < 1e-10);
        for invalid in [
            text.replace("US10Y", "US30Y"),
            text.replace("1796799668", "0"),
            text.replace("4.9895", "null"),
            text.replace("\"rc\":0", "\"rc\":100"),
            "{\"rc\":0,\"data\":null}".into(),
        ] {
            assert!(eastmoney(&invalid, &item, NOW).is_none());
        }
    }
    #[test]
    fn gbk_and_gb18030_decoding() {
        let (bytes, _, _) = encoding_rs::GBK.encode("贵州茅台");
        let (text, _, errors) = encoding_rs::GB18030.decode(&bytes);
        assert!(!errors);
        assert_eq!(text, "贵州茅台");
    }
    #[tokio::test]
    #[ignore = "opt-in public network probe; no real-time or availability guarantee"]
    async fn live_default_market_symbols() {
        let client = reqwest::Client::builder()
            .user_agent("calendar-desktop/0.1")
            .build()
            .unwrap();
        let instruments = crate::domain::markets::presets()
            .into_iter()
            .take(12)
            .collect::<Vec<_>>();
        let result = fetch(&client, instruments.clone()).await;
        for instrument in instruments {
            assert!(
                result.contains_key(&instrument.id),
                "missing {} ({})",
                instrument.id,
                instrument.source
            );
            eprintln!("{} {:?}", instrument.id, result[&instrument.id].quote);
        }
    }
}
