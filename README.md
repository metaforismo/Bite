# Bite

**Bite is a health logging and AI coach app for iOS.** It connects authorized health observations, workouts, nutrition, journaling and encrypted lab reports to a tool-driven coach while keeping source, freshness and data gaps visible.

The current product responds to user-initiated Coach turns and renders measured data. Recurring Coach check-ins and proactive background conversations are deliberately disabled until their local scheduling and cancellation lifecycle is complete.

## Screenshots

| Today | Coach | Journal | Fitness | Biology |
|:---:|:---:|:---:|:---:|:---:|
| ![Today dashboard](docs/screenshots/today.png) | ![Coach chat](docs/screenshots/coach.png) | ![Journal](docs/screenshots/journal.png) | ![Fitness](docs/screenshots/fitness.png) | ![Biology](docs/screenshots/biology.png) |

## What it does

* **Chat with a coach that has your data.** A streaming chat agent with 27 typed tools: it can read an authorized health snapshot, log food from text or a real multimodal photo input, propose workouts and training plans, and track hydration, caffeine, weight and menstrual cycle.
* **Long term memory.** After every conversation turn, a background pass extracts stable facts about you (goals, preferences, barriers), deduplicates them against existing memories with embeddings, and feeds them back as context in future conversations.
* **Lab report understanding.** Upload a PDF or photo of blood work. The pipeline extracts structured biomarkers, stores them encrypted with a per user key, and the coach reasons about them in chat.
* **Clinical Phenotypic Age.** Implements the published Levine 2018 equation only when age at collection and all nine required blood biomarkers are present in one dated lab panel. Wearable and lifestyle data are not converted into years.
* **Healthspan Trend foundation.** Reports source-specific activity, sleep, cardiorespiratory, autonomic and body-data eligibility with auditable baselines, freshness, coverage and exclusions. It deliberately emits no wearable-derived biological age, pace-of-aging number, composite score or unvalidated Recovery percentage.
* **Source-aware health sync.** Apple Health uses anchored queries for sleep stages, heart/vitals, workouts and body measurements with immutable correction/deletion revisions. Google Health uses bounded v4 pages for steps, heart rate, weight, body fat and sleep stages while retaining device/app provenance; daily RHR/HRV use a separate civil-date contract so Bite never invents midnight timestamps.
* **Nutrition summaries and projections.** Descriptive macro summaries use logged food rows. Trend projections require at least seven actually logged days, omit missing days instead of converting them to zero, and expose raw R² fit quality. Journal-to-recovery correlations remain unavailable until paired canonical outcomes exist.
* **Verifiable privacy lifecycle.** Local export covers all registered SwiftData models, photos, settings and widget state. Cloud export captures classified D1 records and encrypted files as checksum-verified entries. Account deletion is recently authenticated, resumable and fenced across Google authorization, Vectorize, R2, D1 and Firebase; it never claims completion early.
* **Widgets and Live Activities.** Home Screen widgets for macros, hydration and energy, plus a workout Live Activity on the lock screen and Dynamic Island.

## How it works

Two apps in one repo:

* **iOS app** (`Bite/`, `BiteWidgets/`): SwiftUI, iOS 26+, SwiftData for local persistence, HealthKit for biometrics. Talks to the worker over SSE for streaming chat.
* **Worker** (`worker/`): Cloudflare Worker in TypeScript. Auth (Firebase JWT), the agent loop, tool registry, Drizzle ORM over D1, R2 for encrypted file storage, Vectorize for memory embeddings.

The agent loop is tool based: the model never writes to the database directly. Every action goes through a typed tool (Zod schemas in `worker/src/tools/`), so outputs are auditable and unit testable.

Model routing goes through OpenRouter (`worker/src/llm/router.ts`), so the stack is provider agnostic. Defaults use OpenAI models: GPT 5.5 for reasoning, GPT 5.4 for vision and structured extraction, GPT 5.4 mini for fast cheap passes, and `text-embedding-3-small` for memory embeddings.

A deeper walkthrough of the agent loop, memory, and the lab pipeline is in [`docs/architecture.md`](docs/architecture.md). The source-aware Apple Health + Google Health/Fitbit plan and the boundary between Phenotypic Age and wearable Healthspan Trend are documented in [`docs/healthspan-google-health.md`](docs/healthspan-google-health.md). Archive formats, erasure stages, retention, and staging gates are defined in [`docs/privacy-export-deletion.md`](docs/privacy-export-deletion.md). Credential-free CI guarantees and the credentialed staging/physical-device gates are defined in [`docs/release-runbook.md`](docs/release-runbook.md).

## Repository layout

```
Bite/             iOS app source (SwiftUI)
BiteWidgets/      Home Screen widgets + Live Activities
BiteTests/        iOS unit tests
worker/           Cloudflare Worker backend (TypeScript, Drizzle, Wrangler)
design-source/    Raw asset exports (Procreate/Figma), committed for reproducibility
docs/specs/       Design specs for major changes
docs/screenshots/ App screenshots used in this README
SETUP.md          Developer onboarding
```

iOS source lives at the repo root because Xcode project paths are relative to `.xcodeproj`; moving it into `apps/ios/` would risk breaking schemes and build settings for no real gain at this size.

## Running it

iOS: open `Bite.xcodeproj` in Xcode. See [`SETUP.md`](./SETUP.md) for environment setup.

Worker:

```bash
cd worker
npm ci
npx wrangler dev
```

Run `scripts/release-preflight.sh repository` to reproduce the complete
credential-free Worker and iOS release gate. See the release runbook for the
protected production and physical-device checks that CI cannot honestly prove.

## Conventions

* Feature work in `feature/*`, bugfixes in `fix/*`, design overhauls in `design/*`.
* Any change touching multiple components ships with a spec in `docs/specs/` first.
* All user facing strings are English. Italian raw values exist in some `Codable` enums for back compat; views use `.displayName`, never `.rawValue`.

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md). You can read the code and use it for noncommercial purposes. Any commercial use needs my written permission. Copyright Francesco Giannicola.
