# compute.date expression grammar

Version 1. The same grammar is used in URL paths (`https://compute.date/<expression>`), in the
`compute_date` MCP tool, and for the `at` field of a scheduled webhook.

## Syntax

```
expression := point | point ".." point
point      := anchor (offset | zone)*            at most one zone per point
anchor     := "now" | "today" | "tomorrow" | "yesterday"
            | ("next" | "last" | "this") "-" weekday
            | YYYY-MM-DD
            | YYYY-MM-DD "T" HH:MM[:SS] [ "Z" | ("+" | "-") HH:MM ]
offset     := ("+" | "-") integer unit
unit       := "y" | "mo" | "w" | "d" | "bd" | "h" | "m" | "s"
zone       := "@" IANA-name                      e.g. @America/Phoenix
weekday    := monday ... sunday | mon ... sun
```

Keywords, units, and zone names are case-insensitive. Whitespace is ignored everywhere, so
`today + 90d` equals `today+90d`. An expression is at most 200 characters.

In a URL path `+` is a literal plus sign, so `https://compute.date/today+90d` works as typed.
(It is only in query strings that `+` means a space.)

## Values

Every point is one of two kinds:

| Kind      | Produced by                                              | Plain-text form             |
| --------- | -------------------------------------------------------- | --------------------------- |
| date      | `today`, `tomorrow`, `yesterday`, weekdays, `YYYY-MM-DD` | `2027-03-11`                |
| date-time | `now`, any literal with `T`, any `h`/`m`/`s` offset      | `2026-12-11T22:44:00-07:00` |

A range (`a..b`) produces a duration, written as ISO 8601 (`P6M19D`, `PT23H`, `-P3D`).

## Zones

A point is read in its `@zone`, else in the request's default zone (`?tz=` or the `timezone`
tool argument), else in UTC. The zone decides:

- what "today" is, for `today`, `tomorrow`, `yesterday`, and weekday anchors;
- which instant a wall-clock literal such as `2026-12-11T09:00` names;
- where midnight is when a date is promoted to a date-time.

A literal with an explicit offset (`...T09:00-07:00` or `...Z`) already names an instant; a zone
then only changes how it is displayed. `?in=<zone>` (tool argument `output_timezone`) displays a
date-time result in another zone, which is how to convert between zones:

```
/2026-12-11T09:00@America/Phoenix?in=Europe/Berlin   ->  2026-12-11T17:00:00+01:00
```

Wall-clock times that a daylight-saving change makes ambiguous or non-existent follow the
"compatible" rule used by Temporal and RFC 5545: a repeated time is its first occurrence, and a
skipped time moves later by the length of the gap.

## Anchors

With today as Friday 2026-12-11:

| Anchor        | Meaning                                              | Result     |
| ------------- | ---------------------------------------------------- | ---------- |
| `next-friday` | first Friday strictly after today                    | 2026-12-18 |
| `last-friday` | most recent Friday strictly before today             | 2026-12-04 |
| `this-friday` | the Friday of the current ISO week (Monday - Sunday) | 2026-12-11 |

## Offsets

Offsets apply left to right, and order can matter: `2026-01-30+1mo+1mo` is `2026-03-28`, not
`2026-03-30`.

| Unit         | Behaviour                                                                                 |
| ------------ | ----------------------------------------------------------------------------------------- |
| `y`, `mo`    | Calendar units. A day missing from the target month clamps to its last day (Jan 31 + 1mo = Feb 28). |
| `w`, `d`     | Calendar days. On a date-time the wall-clock time is kept, so `+1d` across a DST change is 23 or 25 hours. |
| `bd`         | Business days per the calendar (`?cal=`). The start day is never counted; `+0bd` is a no-op. Limit 100,000. |
| `h`, `m`, `s`| Exact elapsed time. Applied to a date, they start from midnight in its zone and yield a date-time. |

`m` is minutes; months are `mo`.

## Business calendars

Saturday and Sunday are never business days. `?cal=` (tool argument `calendar`) adds holidays:

| Id     | Holidays                                                                              |
| ------ | ------------------------------------------------------------------------------------- |
| `none` | None (default).                                                                       |
| `us`   | US federal holidays by current rules, with Friday/Monday observance of weekend dates. |

The `us` rules are applied to every year (Juneteenth from 2021), so they are not a historical
record for years before the current rules existed.

## Ranges

`a..b` is the duration from `a` to `b`, negative when `b` is earlier.

- **Both ends are dates in the same zone:** a calendar duration in years, months, and days, such
  that `a + years + months + days = b`. The result also has `totalDays` and `businessDays`, the
  business days in the half-open interval `[a, b)`.
- **Either end is a date-time, or the dates are in different zones:** exact elapsed time, where
  one day is exactly 24 hours. A date end means midnight in its zone, so
  `today..tomorrow@Pacific/Kiritimati` is the time between those two midnights.

## Limits

Years 1583 to 9999 (the proleptic Gregorian calendar is avoided), checked against the date as
shown: `1583-01-01T00:00@Asia/Tokyo` is valid, and a result that would display outside those
years is a range error. Seconds are the smallest unit.
Leap seconds are not modelled, as in POSIX time.

## Errors

A rejected expression reports a message and, when it applies, the zero-based position of the
problem in the whitespace-stripped expression:

```
$ curl https://compute.date/today+90x
error: expected an offset such as +90d or -2w (units: y, mo, w, d, bd, h, m, s)

today+90x
     ^
```

## Not in version 1

Start/end-of-period anchors (`end-of-month`), nth-weekday-of-month, cron expressions, recurring
schedules, and calendars other than `us`.
