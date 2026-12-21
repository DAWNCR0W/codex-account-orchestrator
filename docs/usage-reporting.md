# Read-only Usage Reporting

`cao gateway status` presents saved configuration and saved usage observations without performing a usage lookup or changing account selection, routing, credentials, login sessions, fallback behavior, or network access.

## Settings versus runtime state

The status output separates:

- **Saved settings**: values read from `gateway.json`.
- **Verified local file state**: account and health information read from local files.
- **Running gateway state**: marked as not verified because this command does not query the running service. Use the authenticated runtime `/status` endpoint for running-service state.

Saved usage observations are labeled separately and are not represented as a new successful lookup.

## Observation states

Each account and usage window is reported independently as `current`, `stale`, `expired`, `unknown_reset`, or `missing`.

- A current observation has a valid timestamp, a known reset time in the future, and an observation age within the freshness interval.
- Stale observations are older than the configured usage refresh interval, or five minutes when that interval is zero.
- Expired observations have a reset time that has passed. They remain visible with their saved timestamps but are not current comparisons.
- Unknown-reset and missing observations are not treated as successful current lookups.
- A partial sample can provide one window while the other window remains `missing`.

The report shows the last saved successful observation and known reset timestamps when available. It never infers a reset-adjusted balance or a successful runtime lookup. `saved_remaining` is only shown for current observations and is arithmetic from the saved used percentage, not a reset balance.

## Windows, samples, and differences

Short (`primary`) and weekly (`secondary`) windows are reported separately. Each window includes:

- The number of valid current samples.
- The maximum-minus-minimum difference in percentage points (`pp`).
- `N/A` for the difference when fewer than two comparable current observations exist.

Percentages and differences are rounded to two decimal places to avoid floating-point noise. Missing values are shown as `N/A`, never as zero usage.
