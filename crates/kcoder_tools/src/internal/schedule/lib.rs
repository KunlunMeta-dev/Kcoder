//! Calendar calculations for previews and durable scheduler consumers.

use chrono::{DateTime, Datelike, Duration as ChronoDuration, TimeZone, Utc};
use kcoder_types::CronSchedule;

/// Host-controlled clock for deterministic previews; never creates or fires a job.
pub fn preview_schedule_after(
    schedule: &CronSchedule,
    after: DateTime<Utc>,
) -> Result<DateTime<Utc>, String> {
    match schedule {
        CronSchedule::At { at } => {
            let at = DateTime::parse_from_rfc3339(at)
                .map_err(|_| "at must be an RFC3339 timestamp".to_string())?
                .with_timezone(&Utc);
            if at > after {
                Ok(at)
            } else {
                Err("scheduled time must be in the future".to_string())
            }
        }
        CronSchedule::Every { every_seconds } if *every_seconds > 0 => {
            let interval = i64::try_from(*every_seconds)
                .ok()
                .and_then(ChronoDuration::try_seconds)
                .ok_or_else(|| "every_seconds is out of range".to_string())?;
            after
                .checked_add_signed(interval)
                .filter(|value| (1..=9999).contains(&value.year()))
                .ok_or_else(|| "scheduled time is out of range".to_string())
        }
        CronSchedule::Every { .. } => Err("every_seconds must be greater than zero".to_string()),
        CronSchedule::Cron { expression } => next_cron_minute(expression, after),
        CronSchedule::ZonedCron {
            expression,
            timezone,
        } => {
            let timezone = timezone
                .parse::<chrono_tz::Tz>()
                .map_err(|_| "invalid IANA timezone".to_string())?;
            next_cron_minute_in_zone(expression, after, timezone)
        }
    }
}

fn next_cron_minute(expression: &str, after: DateTime<Utc>) -> Result<DateTime<Utc>, String> {
    next_cron_minute_in_zone(expression, after, chrono_tz::UTC)
}

fn next_cron_minute_in_zone(
    expression: &str,
    after: DateTime<Utc>,
    timezone: chrono_tz::Tz,
) -> Result<DateTime<Utc>, String> {
    let fields = expression.split_whitespace().collect::<Vec<_>>();
    if fields.len() != 5 {
        return Err(
            "cron expression must have 5 fields: minute hour day month weekday".to_string(),
        );
    }
    let bounds = [
        ("minute", 0, 59),
        ("hour", 0, 23),
        ("day", 1, 31),
        ("month", 1, 12),
        ("weekday", 0, 7),
    ];
    let masks = fields
        .iter()
        .zip(bounds)
        .enumerate()
        .map(|(index, (field, (name, min, max)))| {
            cron_field_mask(field, min, max)
                .map_err(|error| format!("cron field {} ({name}, {min}-{max}): {error}", index + 1))
        })
        .collect::<Result<Vec<_>, _>>()?;
    // Use the longest possible February to distinguish impossible dates
    // from real dates outside the bounded preview window.
    let possible_date = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
        .into_iter()
        .enumerate()
        .any(|(index, days)| {
            masks[3] & (1u64 << (index + 1)) != 0
                && (1..=days).any(|day| masks[2] & (1u64 << day) != 0)
        });
    if !possible_date {
        return Err("cron day does not exist in the selected months".into());
    }
    // Walk local calendar dates rather than millions of UTC minutes. Check
    // both instants of a folded minute and skip nonexistent local times.
    let mut date = after.with_timezone(&timezone).date_naive();
    let matches = |index: usize, n: u32| masks[index] & (1u64 << n) != 0;
    let mut budget = 366 * 24 * 60;
    for _ in 0..=146097 {
        if matches(2, date.day())
            && matches(3, date.month())
            && matches(4, date.weekday().num_days_from_sunday())
        {
            let mut earliest = None;
            'hours: for hour in 0..24 {
                if !matches(1, hour) {
                    continue;
                }
                for minute in 0..60 {
                    if !matches(0, minute) {
                        continue;
                    }
                    if budget == 0 {
                        return Err("cron calendar search limit exceeded".into());
                    }
                    budget -= 1;
                    let local = date
                        .and_hms_opt(hour, minute, 0)
                        .ok_or("invalid scheduled minute")?;
                    let mapped = timezone.from_local_datetime(&local);
                    for candidate in [mapped.earliest(), mapped.latest()].into_iter().flatten() {
                        let utc = candidate.with_timezone(&Utc);
                        if utc > after && earliest.is_none_or(|previous| utc < previous) {
                            earliest = Some(utc);
                        }
                    }
                    if earliest.is_some() && mapped.single().is_some() {
                        break 'hours;
                    }
                }
            }
            if let Some(instant) = earliest {
                return Ok(instant);
            }
        }
        date = date.succ_opt().ok_or("scheduled time is out of range")?;
    }
    Err("cron expression has no valid future calendar date".to_string())
}

#[test]
fn preview_diagnoses_the_first_invalid_field_without_echoing_input() {
    let after = Utc.with_ymd_and_hms(2026, 12, 23, 0, 0, 0).unwrap();
    for (expr, field) in [
        ("99 * * * *", "1 (minute, 0-59)"),
        ("0 99 * * *", "2 (hour, 0-23)"),
        ("0 0 0 * *", "3 (day, 1-31)"),
        ("0 0 * 13 *", "4 (month, 1-12)"),
        ("0 0 * * 8", "5 (weekday, 0-7)"),
    ] {
        assert_eq!(
            next_cron_minute(expr, after).unwrap_err(),
            format!("cron field {field}: cron field is out of range")
        );
    }
}

#[test]
fn leap_day_and_named_days_are_not_limited_to_one_year() {
    let after = Utc.with_ymd_and_hms(2026, 12, 23, 0, 0, 0).unwrap();
    assert!(next_cron_minute("0 9 31 2 *", after).is_err());
    assert_eq!(
        next_cron_minute("0 9 29 Feb *", after).unwrap(),
        Utc.with_ymd_and_hms(2028, 2, 29, 9, 0, 0).unwrap()
    );
    assert_eq!(
        next_cron_minute("0 9 * * MON-FRI", after),
        next_cron_minute("0 9 * * 1-5", after)
    );
    assert_eq!(
        next_cron_minute_in_zone("30 2 14 3 *", after, chrono_tz::America::New_York)
            .unwrap()
            .year(),
        2028
    );
}

fn cron_field_mask(field: &str, min: u32, max: u32) -> Result<u64, String> {
    let mut mask = 0u64;
    let number = |text: &str| -> Result<u32, String> {
        if max == 7
            && let Some(day) = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"]
                .iter()
                .position(|day| day.eq_ignore_ascii_case(text))
        {
            return Ok(day as u32);
        }
        if max == 12
            && let Some(month) = [
                "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
            ]
            .iter()
            .position(|month| month.eq_ignore_ascii_case(text))
        {
            return Ok(month as u32 + 1);
        }
        let value = text
            .parse::<u32>()
            .map_err(|_| "invalid cron field".to_string())?;
        if value < min || value > max {
            return Err("cron field is out of range".to_string());
        }
        Ok(value)
    };
    for part in field.split(',') {
        let (range, step) = if let Some((range, step)) = part.split_once('/') {
            let step = step
                .parse::<u32>()
                .map_err(|_| "invalid cron step".to_string())?;
            if step == 0 {
                return Err("cron step must be greater than zero".to_string());
            }
            (range, step)
        } else {
            (part, 1)
        };
        let (start, end) = if range == "*" {
            (min, max)
        } else if let Some((start, end)) = range.split_once('-') {
            (number(start)?, number(end)?)
        } else {
            let start = number(range)?;
            (start, if part.contains('/') { max } else { start })
        };
        if start > end {
            return Err("cron range is reversed".to_string());
        }
        for value in (start..=end).step_by(step as usize) {
            let value = if max == 7 && value == 7 { 0 } else { value };
            mask |= 1u64 << value;
        }
    }
    Ok(mask)
}

#[cfg(test)]
fn cron_field_matches(field: &str, value: u32, min: u32, max: u32) -> Result<bool, String> {
    Ok(cron_field_mask(field, min, max)? & (1u64 << value) != 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zoned_calendar_keeps_weekdays_month_boundaries_and_dst_instants() {
        let next = |expression: &str, timezone: &str, after: &str| {
            preview_schedule_after(
                &CronSchedule::ZonedCron {
                    expression: expression.into(),
                    timezone: timezone.into(),
                },
                DateTime::parse_from_rfc3339(after)
                    .unwrap()
                    .with_timezone(&Utc),
            )
            .unwrap()
            .to_rfc3339()
        };
        assert_eq!(
            next("30 0 * * 1", "Asia/Tokyo", "2026-09-20T14:00:00Z"),
            "2026-09-20T15:30:00+00:00"
        );
        assert_eq!(
            next("30 0 * * 1-5", "Asia/Tokyo", "2026-09-20T14:00:00Z"),
            "2026-09-20T15:30:00+00:00"
        );
        assert_eq!(
            next("30 0 1 * *", "Asia/Tokyo", "2026-09-30T12:00:00Z"),
            "2026-09-30T15:30:00+00:00"
        );
        assert_eq!(
            next("30 23 1 * *", "America/New_York", "2026-03-01T00:00:00Z"),
            "2026-03-02T04:30:00+00:00"
        );
        assert_eq!(
            next("10 0 * * *", "Asia/Kathmandu", "2026-09-20T18:00:00Z"),
            "2026-09-20T18:25:00+00:00"
        );
        assert_eq!(
            next("30 2 * * *", "Europe/Berlin", "2026-03-28T23:00:00Z"),
            "2026-03-30T00:30:00+00:00"
        );
        assert_eq!(
            next("30 2 * * *", "Europe/Berlin", "2026-10-24T23:00:00Z"),
            "2026-10-25T00:30:00+00:00"
        );
        assert_eq!(
            next("30 2 * * *", "Europe/Berlin", "2026-10-25T00:30:00Z"),
            "2026-10-25T01:30:00+00:00"
        );
        let legacy: CronSchedule =
            serde_json::from_value(serde_json::json!({"kind":"cron","expression":"30 0 * * 1"}))
                .unwrap();
        assert_eq!(
            preview_schedule_after(
                &legacy,
                DateTime::parse_from_rfc3339("2026-09-20T14:00:00Z")
                    .unwrap()
                    .with_timezone(&Utc)
            )
            .unwrap()
            .to_rfc3339(),
            "2026-09-21T00:30:00+00:00"
        );
        assert!(
            serde_json::from_value::<CronSchedule>(
                serde_json::json!({"kind":"cron","expression":"0 9 * * *","timezone":"Asia/Tokyo"})
            )
            .is_err()
        );
    }

    #[test]
    fn studio_weekday_expression_accepts_ranges_and_validates_every_field() {
        assert!(cron_field_matches("1-5", 1, 0, 7).unwrap());
        assert!(cron_field_matches("1-5", 5, 0, 7).unwrap());
        assert!(!cron_field_matches("1-5", 0, 0, 7).unwrap());
        assert!(cron_field_matches("10-20/5", 15, 0, 59).unwrap());
        assert!(!cron_field_matches("10-20/5", 16, 0, 59).unwrap());
        for invalid in ["5-1", "1-8", "*/0", "1,garbage"] {
            assert!(cron_field_matches(invalid, 1, 0, 7).is_err());
        }
    }

    #[test]
    fn cron_parser_supports_lists_steps_and_sunday_seven() {
        assert!(cron_field_matches("*/5", 10, 0, 59).unwrap());
        assert!(cron_field_matches("1,3,7", 3, 0, 7).unwrap());
        assert!(cron_field_matches("7", 0, 0, 7).unwrap());
    }
}
