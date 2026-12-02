//! Offline recurrence in the current system timezone. All timestamps are Unix seconds.
//! The initial occurrence is exactly the anchor, even when it is the later DST fold.
//! Subsequent occurrences retain its wall time, skip gaps, and use the earlier fold.

use chrono::{Datelike, Duration, Local, NaiveDate, NaiveDateTime, Offset, TimeZone};
use serde::{Deserialize, Serialize};

#[path = "recurrence_lunar_data.rs"]
mod lunar_data;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Repeat {
    #[default]
    None,
    Daily,
    Weekly,
    Monthly,
    Yearly,
    LunarYearly,
}

/// First occurrence >= `at_or_after`, never before `anchor_at`.
/// Lunar repeats require the anchor's local solar date to be in 1900..=2100;
/// no generated lunar occurrence is returned outside that solar range.
pub fn next_occurrence(anchor_at: i64, repeat: Repeat, at_or_after: i64) -> Option<i64> {
    occurrence(&Local, anchor_at, repeat, at_or_after, true)
}

/// Last occurrence <= `at_or_before`, never before `anchor_at`.
pub fn previous_occurrence(anchor_at: i64, repeat: Repeat, at_or_before: i64) -> Option<i64> {
    occurrence(&Local, anchor_at, repeat, at_or_before, false)
}

fn local_naive<T: TimeZone>(tz: &T, timestamp: i64) -> Option<NaiveDateTime> {
    let date = tz.timestamp_opt(timestamp, 0).single()?;
    date.naive_utc()
        .checked_add_signed(Duration::seconds(i64::from(
            date.offset().fix().local_minus_utc(),
        )))
}

fn occurrence<T: TimeZone>(
    tz: &T,
    anchor_at: i64,
    repeat: Repeat,
    boundary: i64,
    forward: bool,
) -> Option<i64> {
    let anchor = local_naive(tz, anchor_at)?;
    let lunar_seed = if repeat == Repeat::LunarYearly {
        Some(solar_to_lunar(anchor.date())?)
    } else {
        None
    };
    if boundary <= anchor_at {
        return (forward || boundary == anchor_at).then_some(anchor_at);
    }
    if repeat == Repeat::None {
        return (!forward).then_some(anchor_at);
    }
    let bound = local_naive(tz, boundary)?;
    let mut index = match repeat {
        Repeat::Daily | Repeat::Weekly => (bound.date() - anchor.date())
            .num_days()
            .div_euclid(if repeat == Repeat::Daily { 1 } else { 7 }),
        Repeat::Monthly => {
            i64::from(bound.year() - anchor.year()) * 12 + i64::from(bound.month())
                - i64::from(anchor.month())
        }
        Repeat::Yearly => i64::from(bound.year() - anchor.year()),
        Repeat::LunarYearly => {
            let (year, _, _) = lunar_seed?;
            // A lunar year can overlap the following solar year.
            i64::from(bound.year().min(2100) - year) - i64::from(forward)
        }
        Repeat::None => unreachable!(),
    }
    .max(1);

    loop {
        let date = match repeat {
            Repeat::Daily | Repeat::Weekly => {
                let days = index.checked_mul(if repeat == Repeat::Daily { 1 } else { 7 })?;
                let Some(date) = anchor.date().checked_add_signed(Duration::try_days(days)?) else {
                    return (!forward).then_some(anchor_at);
                };
                Some(date)
            }
            Repeat::Monthly => {
                let month = i64::from(anchor.year()) * 12 + i64::from(anchor.month0()) + index;
                let year = i32::try_from(month.div_euclid(12)).ok()?;
                if !(NaiveDate::MIN.year()..=NaiveDate::MAX.year()).contains(&year) {
                    return (!forward).then_some(anchor_at);
                }
                NaiveDate::from_ymd_opt(year, month.rem_euclid(12) as u32 + 1, anchor.day())
            }
            Repeat::Yearly => {
                let year = i32::try_from(i64::from(anchor.year()) + index).ok()?;
                if !(NaiveDate::MIN.year()..=NaiveDate::MAX.year()).contains(&year) {
                    return (!forward).then_some(anchor_at);
                }
                NaiveDate::from_ymd_opt(year, anchor.month(), anchor.day())
            }
            Repeat::LunarYearly => {
                let (year, month, day) = lunar_seed?;
                let year = i32::try_from(i64::from(year) + index).ok()?;
                if year > 2100 {
                    return if forward { None } else { Some(anchor_at) };
                }
                lunar_to_solar(year, month, day)
            }
            Repeat::None => unreachable!(),
        };
        if let Some(date) = date {
            if let Some(candidate) = tz
                .from_local_datetime(&date.and_time(anchor.time()))
                .earliest()
            {
                let timestamp = candidate.timestamp();
                if timestamp > anchor_at
                    && ((forward && timestamp >= boundary) || (!forward && timestamp <= boundary))
                {
                    return Some(timestamp);
                }
            }
        }
        if !forward && index == 1 {
            return Some(anchor_at);
        }
        index += if forward { 1 } else { -1 };
    }
}

fn solar_to_lunar(date: NaiveDate) -> Option<(i32, i32, u32)> {
    if !(1900..=2100).contains(&date.year()) {
        return None;
    }
    let ordinal = date.num_days_from_ce();
    let index = lunar_data::YEARS
        .partition_point(|&(start, _)| start <= ordinal)
        .checked_sub(1)?;
    let (start, bits) = lunar_data::YEARS[index];
    let leap = bits & 15;
    let mut offset = ordinal - start;
    for slot in 0..(12 + u32::from(leap != 0)) {
        let length = 29 + ((bits >> (slot + 4)) & 1) as i32;
        let month = if leap != 0 && slot == leap {
            -(leap as i32)
        } else {
            (slot + 1 - u32::from(leap != 0 && slot > leap)) as i32
        };
        if offset < length {
            return Some((1899 + index as i32, month, offset as u32 + 1));
        }
        offset -= length;
    }
    None
}

fn lunar_to_solar(year: i32, month: i32, day: u32) -> Option<NaiveDate> {
    let &(start, bits) = lunar_data::YEARS.get(usize::try_from(year - 1899).ok()?)?;
    let leap = bits & 15;
    let slot = if month < 0 {
        if -month as u32 != leap || leap == 0 {
            return None;
        }
        leap
    } else {
        month as u32 - 1 + u32::from(leap != 0 && month as u32 > leap)
    };
    let length = 29 + ((bits >> (slot + 4)) & 1);
    if day == 0 || day > length {
        return None;
    }
    let preceding: u32 = (0..slot).map(|i| 29 + ((bits >> (i + 4)) & 1)).sum();
    let date = NaiveDate::from_num_days_from_ce_opt(start + (preceding + day - 1) as i32)?;
    (1900..=2100).contains(&date.year()).then_some(date)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use chrono_tz::{America::New_York, Australia::Lord_Howe, Pacific::Apia};

    fn utc(year: i32, month: u32, day: u32) -> i64 {
        Utc.with_ymd_and_hms(year, month, day, 9, 15, 23)
            .single()
            .unwrap()
            .timestamp()
    }

    fn check(anchor: i64, repeat: Repeat, boundary: i64, next: Option<i64>, previous: Option<i64>) {
        assert_eq!(occurrence(&Utc, anchor, repeat, boundary, true), next);
        assert_eq!(occurrence(&Utc, anchor, repeat, boundary, false), previous);
    }

    #[test]
    fn serde_names_and_default_are_stable() {
        assert_eq!(Repeat::default(), Repeat::None);
        for (repeat, name) in [
            (Repeat::None, "none"),
            (Repeat::Daily, "daily"),
            (Repeat::Weekly, "weekly"),
            (Repeat::Monthly, "monthly"),
            (Repeat::Yearly, "yearly"),
            (Repeat::LunarYearly, "lunar_yearly"),
        ] {
            assert_eq!(
                serde_json::to_string(&repeat).unwrap(),
                format!("\"{name}\"")
            );
            assert_eq!(
                serde_json::from_str::<Repeat>(&format!("\"{name}\"")).unwrap(),
                repeat
            );
        }
    }

    #[test]
    fn all_modes_include_anchor_and_never_return_pre_anchor() {
        let anchor = utc(2024, 2, 10);
        for repeat in [
            Repeat::None,
            Repeat::Daily,
            Repeat::Weekly,
            Repeat::Monthly,
            Repeat::Yearly,
            Repeat::LunarYearly,
        ] {
            check(anchor, repeat, anchor - 1, Some(anchor), None);
            check(anchor, repeat, anchor, Some(anchor), Some(anchor));
        }
        check(anchor, Repeat::None, anchor + 1, None, Some(anchor));
        assert_eq!(next_occurrence(anchor, Repeat::None, anchor), Some(anchor));
        assert_eq!(
            previous_occurrence(anchor, Repeat::None, anchor),
            Some(anchor)
        );
    }

    #[test]
    fn daily_weekly_exact_second_boundaries_and_long_jumps() {
        for (repeat, days) in [(Repeat::Daily, 1), (Repeat::Weekly, 7)] {
            let anchor = utc(1900, 1, 1);
            let second = anchor + days * 86400;
            check(anchor, repeat, second - 1, Some(second), Some(anchor));
            check(anchor, repeat, second, Some(second), Some(second));
            check(
                anchor,
                repeat,
                second + 1,
                Some(second + days * 86400),
                Some(second),
            );
            let far = anchor + days * 86400 * 100_000;
            check(anchor, repeat, far, Some(far), Some(far));
        }
    }

    #[test]
    fn monthly_keeps_seed_day_and_skips_short_months() {
        let anchor = utc(2024, 1, 31);
        let march = utc(2024, 3, 31);
        check(
            anchor,
            Repeat::Monthly,
            anchor + 1,
            Some(march),
            Some(anchor),
        );
        check(anchor, Repeat::Monthly, march, Some(march), Some(march));
        check(
            anchor,
            Repeat::Monthly,
            march + 1,
            Some(utc(2024, 5, 31)),
            Some(march),
        );
        check(
            anchor,
            Repeat::Monthly,
            utc(2025, 1, 31),
            Some(utc(2025, 1, 31)),
            Some(utc(2025, 1, 31)),
        );
        let leap_day = utc(2024, 2, 29);
        check(
            leap_day,
            Repeat::Monthly,
            utc(2025, 2, 28),
            Some(utc(2025, 3, 29)),
            Some(utc(2025, 1, 29)),
        );
    }

    #[test]
    fn yearly_leap_birthdays_skip_non_leap_years_and_2100() {
        let anchor = utc(2024, 2, 29);
        check(
            anchor,
            Repeat::Yearly,
            anchor + 1,
            Some(utc(2028, 2, 29)),
            Some(anchor),
        );
        check(
            anchor,
            Repeat::Yearly,
            utc(2028, 2, 29),
            Some(utc(2028, 2, 29)),
            Some(utc(2028, 2, 29)),
        );
        check(
            anchor,
            Repeat::Yearly,
            utc(2100, 3, 1),
            Some(utc(2104, 2, 29)),
            Some(utc(2096, 2, 29)),
        );
    }

    fn stamp(date: NaiveDate) -> i64 {
        date.and_hms_opt(9, 15, 23).unwrap().and_utc().timestamp()
    }

    #[test]
    fn lunar_new_year_and_leap_month_identity() {
        let anchor = utc(2024, 2, 10);
        let next = utc(2025, 1, 29);
        check(
            anchor,
            Repeat::LunarYearly,
            anchor + 1,
            Some(next),
            Some(anchor),
        );
        check(anchor, Repeat::LunarYearly, next, Some(next), Some(next));
        check(
            anchor,
            Repeat::LunarYearly,
            next + 1,
            Some(utc(2026, 2, 17)),
            Some(next),
        );

        // 2023 leap second month recurs in 2042, not ordinary month 2 in 2024.
        let anchor = utc(2023, 3, 22);
        assert_eq!(
            solar_to_lunar(NaiveDate::from_ymd_opt(2023, 3, 22).unwrap()),
            Some((2023, -2, 1))
        );
        let next = stamp(lunar_to_solar(2042, -2, 1).unwrap());
        check(
            anchor,
            Repeat::LunarYearly,
            anchor + 1,
            Some(next),
            Some(anchor),
        );
        check(anchor, Repeat::LunarYearly, next, Some(next), Some(next));
        let ordinary = utc(2023, 2, 20);
        check(
            ordinary,
            Repeat::LunarYearly,
            ordinary + 1,
            Some(utc(2024, 3, 10)),
            Some(ordinary),
        );
    }

    #[test]
    fn lunar_day_thirty_skips_short_month_years() {
        let anchor = stamp(lunar_to_solar(2023, 12, 30).unwrap());
        assert!(lunar_to_solar(2024, 12, 30).is_none());
        let next_year = (2025..=2100)
            .find(|&year| lunar_to_solar(year, 12, 30).is_some())
            .unwrap();
        let next = stamp(lunar_to_solar(next_year, 12, 30).unwrap());
        check(
            anchor,
            Repeat::LunarYearly,
            anchor + 1,
            Some(next),
            Some(anchor),
        );
        check(
            anchor,
            Repeat::LunarYearly,
            next - 1,
            Some(next),
            Some(anchor),
        );
        check(anchor, Repeat::LunarYearly, next, Some(next), Some(next));
    }

    #[test]
    fn lunar_table_round_trips_every_supported_solar_day() {
        let mut date = NaiveDate::from_ymd_opt(1900, 1, 1).unwrap();
        while date.year() <= 2100 {
            let (year, month, day) = solar_to_lunar(date).unwrap();
            assert_eq!(lunar_to_solar(year, month, day), Some(date));
            date = date.succ_opt().unwrap();
        }
        assert_eq!(
            solar_to_lunar(NaiveDate::from_ymd_opt(1900, 1, 1).unwrap()),
            Some((1899, 12, 1))
        );
        for anchor in [utc(1899, 12, 31), utc(2101, 1, 1)] {
            check(anchor, Repeat::LunarYearly, anchor, None, None);
        }
        let anchor = utc(2100, 12, 31);
        check(anchor, Repeat::LunarYearly, anchor + 1, None, Some(anchor));
        check(
            utc(1900, 1, 1),
            Repeat::LunarYearly,
            utc(2102, 1, 1),
            None,
            Some(stamp(lunar_to_solar(2100, 12, 1).unwrap())),
        );
    }

    #[test]
    fn dst_gap_is_skipped_in_both_directions_and_wall_time_is_preserved() {
        let anchor = New_York
            .with_ymd_and_hms(2024, 3, 9, 2, 30, 17)
            .single()
            .unwrap()
            .timestamp();
        let next = New_York
            .with_ymd_and_hms(2024, 3, 11, 2, 30, 17)
            .single()
            .unwrap()
            .timestamp();
        assert_eq!(next - anchor, 47 * 3600);
        assert_eq!(
            occurrence(&New_York, anchor, Repeat::Daily, anchor + 1, true),
            Some(next)
        );
        assert_eq!(
            occurrence(&New_York, anchor, Repeat::Daily, next - 1, false),
            Some(anchor)
        );
        assert_eq!(
            occurrence(&New_York, anchor, Repeat::Daily, next, false),
            Some(next)
        );
        let weekly = New_York
            .with_ymd_and_hms(2024, 3, 3, 2, 30, 17)
            .single()
            .unwrap()
            .timestamp();
        let expected = New_York
            .with_ymd_and_hms(2024, 3, 17, 2, 30, 17)
            .single()
            .unwrap()
            .timestamp();
        assert_eq!(
            occurrence(&New_York, weekly, Repeat::Weekly, weekly + 1, true),
            Some(expected)
        );
    }

    #[test]
    fn dst_fold_chooses_earlier_but_initial_anchor_remains_exact() {
        let anchor = New_York
            .with_ymd_and_hms(2024, 11, 2, 1, 30, 0)
            .single()
            .unwrap()
            .timestamp();
        let fold = New_York.with_ymd_and_hms(2024, 11, 3, 1, 30, 0);
        let early = fold.clone().earliest().unwrap().timestamp();
        let late = fold.latest().unwrap().timestamp();
        let next = New_York
            .with_ymd_and_hms(2024, 11, 4, 1, 30, 0)
            .single()
            .unwrap()
            .timestamp();
        assert_eq!(late - early, 3600);
        assert_eq!(
            occurrence(&New_York, anchor, Repeat::Daily, early, true),
            Some(early)
        );
        assert_eq!(
            occurrence(&New_York, anchor, Repeat::Daily, early, false),
            Some(early)
        );
        assert_eq!(
            occurrence(&New_York, anchor, Repeat::Daily, late, true),
            Some(next)
        );
        assert_eq!(
            occurrence(&New_York, anchor, Repeat::Daily, late, false),
            Some(early)
        );
        assert_eq!(
            occurrence(&New_York, late, Repeat::Daily, early, true),
            Some(late)
        );
        assert_eq!(
            occurrence(&New_York, late, Repeat::Daily, late, false),
            Some(late)
        );
        assert_eq!(
            occurrence(&New_York, late, Repeat::Daily, late + 1, true),
            Some(next)
        );
    }

    #[test]
    fn monthly_yearly_and_lunar_candidates_also_skip_dst_gaps() {
        let local = |year, month, day| {
            New_York
                .with_ymd_and_hms(year, month, day, 2, 30, 0)
                .single()
                .unwrap()
                .timestamp()
        };
        for (anchor, repeat, expected) in [
            (local(2024, 2, 10), Repeat::Monthly, local(2024, 4, 10)),
            (local(2023, 3, 10), Repeat::Yearly, local(2025, 3, 10)),
            (local(2023, 2, 20), Repeat::LunarYearly, local(2025, 2, 28)),
        ] {
            assert_eq!(
                occurrence(&New_York, anchor, repeat, anchor + 1, true),
                Some(expected)
            );
            assert_eq!(
                occurrence(&New_York, anchor, repeat, expected - 1, false),
                Some(anchor)
            );
            assert_eq!(
                occurrence(&New_York, anchor, repeat, expected, false),
                Some(expected)
            );
        }
    }

    #[test]
    fn half_hour_dst_and_whole_date_gap_are_not_fixed_duration_repeats() {
        let anchor = Lord_Howe
            .with_ymd_and_hms(2024, 10, 5, 2, 15, 0)
            .single()
            .unwrap()
            .timestamp();
        let next = Lord_Howe
            .with_ymd_and_hms(2024, 10, 7, 2, 15, 0)
            .single()
            .unwrap()
            .timestamp();
        assert_eq!(
            occurrence(&Lord_Howe, anchor, Repeat::Daily, anchor + 1, true),
            Some(next)
        );
        assert_eq!(
            occurrence(&Lord_Howe, anchor, Repeat::Daily, next - 1, false),
            Some(anchor)
        );
        let anchor = Apia
            .with_ymd_and_hms(2011, 12, 29, 12, 0, 0)
            .single()
            .unwrap()
            .timestamp();
        let next = Apia
            .with_ymd_and_hms(2011, 12, 31, 12, 0, 0)
            .single()
            .unwrap()
            .timestamp();
        assert_eq!(
            occurrence(&Apia, anchor, Repeat::Daily, anchor + 1, true),
            Some(next)
        );
        assert_eq!(
            occurrence(&Apia, anchor, Repeat::Daily, next, false),
            Some(next)
        );
    }

    #[test]
    fn invalid_timestamps_fail_without_panicking() {
        assert_eq!(next_occurrence(i64::MAX, Repeat::Daily, i64::MAX), None);
        assert_eq!(previous_occurrence(i64::MIN, Repeat::Yearly, 0), None);
        assert_eq!(next_occurrence(0, Repeat::Monthly, i64::MAX), None);
    }
}
