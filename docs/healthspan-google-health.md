# Healthspan and Google Health architecture

This document fixes the product and scientific boundary for Bite's Apple
Health, Google Health/Fitbit, recovery, healthspan, and aging features. It is a
shipping contract: implementations must fail closed when required data is
missing and must not turn consumer wearable estimates into medical certainty.

## Product boundary

Bite exposes three separate concepts:

1. **Daily Recovery** is a short-horizon wellness signal. It may use recent
   sleep, training load, resting heart rate, and source-specific HRV relative
   to a personal baseline. It must show freshness, coverage, and exclusions.
   The current release does not compute a Recovery score; its endpoint returns
   `null` until a versioned model is prospectively validated.
2. **Healthspan Trend** is a slow-moving, non-age wellness trajectory across
   cardiorespiratory fitness, activity, sleep regularity, autonomic recovery,
   and body composition. It is not enabled until the longitudinal observation
   and validation pipeline exists. It must never report "years younger" or
   claim to predict lifespan or disease.
3. **Clinical Phenotypic Age** is the published Levine 2018 mortality-risk
   model. Bite computes it only from date of birth and all nine required blood
   biomarkers from one dated panel: albumin, creatinine, glucose, CRP,
   lymphocyte percentage, MCV, RDW, alkaline phosphatase, and WBC. The source
   equation and units come from the [original paper and supplement](https://www.aging-us.com/article/101414/text/).
   The implementation is also cross-checked against the published
   [BioAge toolkit](https://github.com/dayoonkwon/BioAge), using its original
   Levine coefficients rather than a newly fitted model.

True DunedinPACE is a DNA-methylation assay. Bite may import a certified lab
result in the future, but it will not recreate DunedinPACE from wearable data.

Onboarding answers, nutrition logs, Apple Health and Fitbit observations can explain context and determine whether a domain has enough source-consistent evidence. They are not substitute biomarkers for Phenotypic Age and are not inputs to a pace-of-aging estimate. The repository claim lint and fail-closed response tests enforce this boundary; they do not constitute clinical validation.

## Fitbit device and API choice

Bite uses the cloud-based **Google Health API v4** on iOS for data that a
user's Fitbit account has synced to Google. Authorization includes the minimum
read-only settings scope needed for Google's `pairedDevices` inventory. Bite
can display Google's product name, device type, battery state, last-sync time
and advertised capabilities, but does not retain its resource name, serial,
MAC address or another stable hardware identifier. This remains cloud account
inventory, not proof of a direct Bluetooth connection. Health Connect is a
separate Android on-device platform.

The [official Google Health data-type index](https://developers.google.com/health/data-types?hl=en)
currently exposes the ingredients Bite needs: heart rate, resting heart rate,
HRV, sleep, SpO2, respiratory rate, sleep-temperature derivations, steps,
active energy/minutes, sedentary periods, exercise, heart-rate zones, VO2 max,
weight, and body fat. Data is available only after the device syncs through
Google's app, so every UI must show measurement time and sync freshness.

Bite currently imports physical-time steps, heart rate, weight, body fat and
sleep-stage segments, plus civil-only daily resting heart rate and daily HRV. The production mapper also ingests
the official intraday HRV, instantaneous and daily sleep SpO2, sleep-stage and daily respiratory rate,
daily sleep-temperature derivation, run/method-specific/daily VO2 max, and absolute core-body-temperature types.
Each type retains its documented filter field, physical or civil-time semantics, provider protocol, quality metadata,
immutable correction revisions and deletion tombstones. A malformed point is quarantined without converting absence
into deletion.

Activity ingestion also includes reconciled active-energy intervals, activity-level-specific active minutes,
worn sedentary periods, activity-level intervals, distance, elevation gain, active-zone minutes, time in heart-rate
zones, swim strokes, and exercise sessions. Exercise keeps the provider's unknown/future exercise type verbatim,
stores elapsed and pause-excluding active duration separately, and retains summary calories/steps only as provenance
metadata. Those session summaries are never added to the canonical interval totals, preventing double counting.
Google limits exercise and sleep list pages to 25 records; Bite enforces that limit while continuing from the provider
page token.

Activity quantities remain semantically separate: `active_zone_minutes` is Fitbit's intensity-weighted credit,
`time_in_heart_rate_zone` is elapsed time in a named zone, `active_minutes` is the provider's aggregate by intensity,
and `activity_level_duration` is the duration of a classified activity-level interval. Unknown future classifications
retain their provider value in protocol metadata; explicit `UNSPECIFIED` values are quarantined rather than guessed.
Sleep and exercise are admitted to a pinned sync window by their physical session end (`start <= end < endExclusive`),
after the wider civil-time API query, so timezone offsets cannot leak adjacent sessions into the scan.

The list sync intentionally does not synthesize floors, total calories, or calories-in-heart-rate-zone: those are
rollup-only products and require a separate rollup checkpoint/reconciliation contract. Until that pipeline exists,
the capability matrix reports them as unsupported rather than deriving or double-counting them from raw intervals.

Temperature semantics are intentionally non-interchangeable: `skin_temperature_delta` is only the nightly skin
temperature minus Google's documented rolling 30-day median baseline, while `core_body_temperature` is an absolute
Celsius measurement with its provider measurement location. Daily SpO2 lower and upper values are confidence bounds,
not observed minimum/maximum values. Daily VO2's provider `estimated` flag remains explicit. Apple SDNN, Google RMSSD,
Google SDNN, measured VO2, provider-estimated VO2 and all source protocols remain separate facts; the Coach receives
only a source-attributed structured summary and must not infer diagnosis, Recovery, biological age, or pace of aging.
The latter live in a separate civil-date model; sync time is not presented as
measurement time. `DataSource` application, platform, recording method and
device display name are retained as provenance. A display name is not proof of
a particular retail device model.

Healthspan calendar windows require the user's explicit IANA civil timezone
(`civilTimeZoneId` on `PATCH /v1/users/me`). The Worker never substitutes its
host timezone. Daily Google facts remain civil dates: freshness is calendar-day
age in that timezone, without manufacturing a midnight instant.

Google sleep ingestion retains official `summary.minutesAsleep` for classic,
no-stage, and nap sessions. Stage segments remain separate evidence, and the
provider `stagesStatus` is retained so rejected stages are not presented as
measured. Mapping failures are quarantined per point: valid peers are stored,
but absence tombstones are suppressed for the incomplete scan.

The public type index does **not** expose Fitbit's proprietary Readiness,
Resilience, Cardio Load, Target Cardio Load, or Sleep Score as importable data
types. Bite must not promise to import those scores. It may later compute
clearly named, versioned Bite metrics from the exposed observations.

## Source-aware observation contract

The Worker now implements this boundary in `health_observations` and the
authenticated `POST /v1/health-observations` Apple batch endpoint. Google
provider rows are accepted only from the server-side Google sync pipeline, so
an authenticated client cannot spoof Fitbit provenance. Revisions are
immutable and idempotent by provider/external ID/provider field/revision, so
one Google v4 data point can preserve multiple canonical facts. Reusing a fact
revision with different content is a conflict, not an overwrite. Daily reconciliation
never sums Apple and Google totals; a cross-provider overlap remains unresolved
until a metric-specific source preference is explicit. Before derivation, only
the highest revision in each provider/external-ID chain survives, so a newer
tombstone cannot accidentally reveal an older value. Samples and arbitrary
intervals are not collapsed by civil date; they remain separate facts for a
later metric-specific aggregation pipeline.

The ingestion PR must preserve immutable raw observations before deriving
daily features. At minimum every observation needs:

- canonical metric, value, canonical unit, statistic, granularity, provider
  field, measurement protocol/window, physiological context, and provider
  algorithm version where available;
- physical UTC start/end plus authoritative offsets at both boundaries, civil
  date, and optional IANA zone identities when the provider supplies them;
- provider, stable source-lineage ID, source app, device model, recording
  method, and external record ID;
- captured, synced, and ingested timestamps;
- revision/deletion state, sample count, expected coverage, and quality flags;
- explicit missing reason: not measured, not synced, denied, unsupported,
  off-wrist, invalid, or excluded. Missing is never encoded as zero.

Apple HRV SDNN and Google/Fitbit RMSSD/LF/HF remain distinct features. Bite
must not merge them into one raw HRV series. Overlapping Apple and Google
steps, calories, sleep, and workouts must be reconciled, not summed.

Google stores physical timestamps and local offsets and documents 23/25-hour
days and travel. Tests must cover both DST directions, travel, delayed sync,
duplicate observations, revisions, true zero versus absence, and provider
changes.

## Healthspan Trend eligibility

The first version should show domain trends before any composite score:

- cardiorespiratory: source-attributed VO2 max, RHR, walking HR, and heart-rate
  recovery where available;
- activity: steps, active minutes, sedentary time, zones, and workout
  consistency using nonlinear dose response;
- sleep/circadian: duration, regularity, midpoint variability, and wake burden;
- autonomic/recovery: source-specific nocturnal HRV, RHR deviation,
  respiratory rate, and temperature deviation;
- metabolic/body: consistent weight/body-fat trend; nutrition and onboarding
  remain explanatory context, not invented biomarkers.

A future composite or aging model requires prospective validation and explicit
handling for acute illness, pregnancy/postpartum, major surgery, medication
changes, arrhythmia/pacemaker, travel, shift-work transitions, and device
transitions. Those conditions are not inferred by the current endpoint, so it
does not emit a composite or aging estimate.

The current result stores model ID/version, canonical input digest, source mix,
coverage, exclusions, evidence counts, and per-series digests. Re-running with
the same model version, canonical inputs, and `asOf` computation context must
reproduce the same output.

The Worker exposes the first read-only foundation at
`GET /v1/health-trends/eligibility`. `healthspan-trend-v1` never emits a
composite, biological age, pace-of-aging value, or Recovery score. It reports
strict provider/source/protocol/device/algorithm series and auditable window
bounds. Early calibration requires 28 valid baseline days in the 42 calendar
days before a 14-day current window with at least 10 valid days. Established
state requires at least 20 valid days in each of two adjacent 28-day windows.
Medians are compared with MAD dispersion and IQR fallback. Skewed non-negative
activity measures use `log1p` only for the robust comparison; the response also
keeps raw-unit medians and changes for auditability. Data older than 36 hours is
warned; older than 72 hours suppresses the trend. The data-quality score is not
clinical confidence. Latest revisions, tombstones, missing values, true zero,
overlap, source conflicts, coverage, input digests, and evidence counts remain
visible in the response.

The iOS Biology screen consumes that endpoint directly. It renders each domain
as `More data`, `Early`, `Established`, `Stale`, or `Choose source`, preserves
provider and device provenance, and labels median direction as non-clinical.
Transport or authentication failures are shown as temporarily unavailable and
are never converted into zero, insufficient biology, or a synthetic score.
The UI deliberately does not derive biological age, pace of aging, Recovery,
or a composite from the eligibility payload.

## Google connection sequence

The OAuth connection lifecycle is implemented in the Worker and documented in
[`google-health-oauth-setup.md`](google-health-oauth-setup.md). Live staging
acceptance still requires a configured Google Cloud project, allowlisted real
account, deployed HTTPS callback, and iOS Firebase authentication.

1. iOS starts Google OAuth authorization-code + PKCE in the system browser.
2. The Worker validates state and exchanges the code; the client never holds a
   Google client secret or long-lived refresh token.
3. Request only read scopes needed for visible features: activity/fitness,
   health measurements, and sleep. Add profile or rhythm scopes later and only
   in context.
4. Store refresh tokens encrypted, support revoke/disconnect/delete, and map
   the account to Google's health user ID.
5. Backfill a bounded window with resumable pagination and continue it with a
   fair repair cron. Webhooks may later reduce latency, but are not part of the
   current implementation and cannot replace scheduled repair scans.
6. Reconcile `google-wearables` data against Apple observations with
   metric-specific source rules and expose source/freshness/conflicts in UI.

## Privacy and claims

The [Google Health API Developer and User Data Policy](https://developers.google.com/health/policies/health-api-developer-user-data-policy)
applies to raw, aggregated, anonymized, and derived data. Bite must request
minimum scopes, present in-context disclosure, provide deletion controls, and
must not use health data for ads or sale. Raw longitudinal streams should stay
inside deterministic ingestion/feature jobs; the coach receives only the
minimum structured summary needed for the visible interaction.

Safe copy describes wellness trends, available inputs, uncertainty, and data
gaps. Bite must not claim that a wearable score diagnoses, prevents, predicts,
or treats disease; slows aging; adds years of life; or is an accurate
biological-age test without prospective validation and appropriate regulatory
review.

## Seven-PR delivery sequence

1. Secure encrypted health ingestion and privacy lifecycle.
2. Published Clinical Phenotypic Age with strict panel eligibility.
3. Worker dependency and deployment hardening.
4. Source-aware immutable health observations.
5. Secure Google Health OAuth and iOS connection lifecycle.
6. Resumable Google Health backfill plus richer Apple Health sync.
7. Deterministic domain-only Healthspan Trend, honest Recovery/data-quality
   states, UI performance cleanup, and final privacy/verification pass.

Direct live-workout heart rate and device-specific capability claims remain a
separate research track. They must not appear as available until Google
documents a permitted interface and it is validated on physical hardware.
