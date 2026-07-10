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

## Google Fitbit Air and API choice

Google Fitbit Air is a screenless Fitbit tracker with optical heart rate, a
3-axis accelerometer, SpO2, and skin-temperature sensing. Bite should use
the cloud-based **Google Health API v4** on iOS. Google describes it as the next
generation of the Fitbit Web API on Google OAuth 2.0; Health Connect is a
different Android-only on-device platform.

The [official Google Health data-type index](https://developers.google.com/health/data-types?hl=en)
currently exposes the ingredients Bite needs: heart rate, resting heart rate,
HRV, sleep, SpO2, respiratory rate, sleep-temperature derivations, steps,
active energy/minutes, sedentary periods, exercise, heart-rate zones, VO2 max,
weight, and body fat. Data is available only after the device syncs through
Google's app, so every UI must show measurement time and sync freshness.

The public type index does **not** expose Fitbit's proprietary Readiness,
Resilience, Cardio Load, Target Cardio Load, or Sleep Score as importable data
types. Bite must not promise to import those scores. It may later compute
clearly named, versioned Bite metrics from the exposed observations.

## Source-aware observation contract

The Worker now implements this boundary in `health_observations` and the
authenticated `POST /v1/health-observations` batch endpoint. Revisions are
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

Require a 28–42 day personal baseline, at least 14 valid days before any
provisional output, at least 70% expected coverage per domain, and at least
three eligible domains for a composite. Acute illness, pregnancy/postpartum,
major surgery, medication changes, arrhythmia/pacemaker, travel, shift-work
transitions, and device transitions must suppress or qualify interpretation.

Every result stores model ID/version, input digest, evidence IDs, source mix,
coverage, exclusions, and computation time. Re-running the same version on the
same input digest must reproduce the same output.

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
5. Backfill a bounded window with resumable pagination, then use signed
   webhooks plus a repair scan. Webhooks enqueue idempotent interval fetches;
   they do not contain the measurements themselves.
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

## Focused delivery sequence

- PR A: secure file ingestion and privacy lifecycle.
- PR B: this scientific boundary plus clinical Phenotypic Age.
- PR C: source-neutral observations and fail-closed daily reconciliation
  (implemented); local-to-worker sync remains next.
- PR D: Google OAuth, encrypted tokens, disconnect/delete, and connection UI
  (implemented in code; live Google staging acceptance remains a release gate).
- PR E: backfill, webhooks, reconciliation, and data-quality UI.
- PR F: Daily Recovery with baseline/exclusion tests.
- PR G: silent-mode validation, then Healthspan Trend domain UI.
- PR H: research direct live-workout HR only if Google documents and permits a
  compatible Fitbit Air Bluetooth profile; do not present it as available
  before validation on physical hardware.
