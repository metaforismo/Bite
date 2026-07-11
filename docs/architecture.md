# Architecture

This document explains how a single message travels through Bite, and how the proactive pieces work. It complements the high level overview in the root [README](../README.md).

## The agent loop

```
iOS app (SwiftUI)                Cloudflare Worker
─────────────────                ─────────────────
user types a message  ──POST──▶  /v1/chat/stream (SSE)
                                 1. auth middleware verifies the Firebase JWT
                                 2. context builder loads profile, recent data,
                                    relevant memories (Vectorize search)
                                 3. model call with the tool registry attached
                                 4. tool calls execute server side against D1
                                    (every tool input/output is Zod validated)
                                 5. text deltas, thinking states and artifacts
                                    stream back as SSE events
UI renders streaming  ◀──SSE──   6. after the turn, a fast model pass extracts
text, tool receipts                 new user facts, dedupes them by embedding
and artifact cards                  similarity, and stores the novel ones
```

Key decision: **the model never touches the database directly**. Every read and write goes through one of the 29 typed tools in `worker/src/tools/`. Each tool declares its input and output schema with Zod, so a malformed model call fails loudly instead of corrupting state, and every tool is unit testable in isolation.

## Model routing

`worker/src/llm/router.ts` is a thin wrapper around the OpenAI SDK pointed at OpenRouter. Tools pick a tier, not a vendor string:

| Tier | Default model | Used for |
|---|---|---|
| `primary` | `openai/gpt-5.5` | Coach conversations, plans, workouts |
| `mid` | `openai/gpt-5.4` | Structured extraction (macros, lab parsing) |
| `cheap` | `openai/gpt-5.4-mini` | Memory extraction, classification, triage |
| `vision` | `openai/gpt-5.4` | Meal photos, lab document images |

Embeddings use `openai/text-embedding-3-small` (`worker/src/llm/embed.ts`). Swapping any tier is a one line change.

## Memory

After every assistant turn, `worker/src/llm/memory.ts` runs a cheap pass that proposes zero to three stable user facts (goals, preferences, barriers). Each candidate is deduplicated twice: first by exact text, then by cosine similarity above 0.92 against existing memory embeddings in Vectorize. Only novel facts are stored, and they are injected as context in future conversations. This keeps memory high signal instead of accumulating noise.

## Proactive pieces

* **Check ins**: recurring agent-scheduled check-ins are intentionally disabled until the Worker result is durably mirrored into a local notification schedule with edit and cancellation support.
* **Nutrition analysis** (`addFoodEntry`, `analyzeImpact`, `predict`): meal photos use OpenAI-compatible multimodal image parts after authenticated decryption; contradictory macro energy is rejected and the client civil date owns diary assignment. Summaries and projections use fields that exist in the food log. Projections require at least seven logged days, omit missing days, and expose raw R² fit quality. Journal-to-sleep/recovery impact remains unavailable until paired canonical health outcomes exist.
* **Clinical Phenotypic Age** (`computeBiologicalAge`): the published Levine 2018 clinical equation, computed only from a dated, complete nine-biomarker panel plus date of birth. It returns `insufficient_data` instead of substituting wearable or lifestyle signals.

## Lab report pipeline

`worker/src/jobs/analyze.ts`: the user uploads a PDF or photo through the authenticated worker over HTTPS. The worker validates the declared type, size, and file signature, then encrypts the bytes before R2 storage with a per-user AES-GCM key derived in `worker/src/encryption.ts`. D1 claim tokens fence concurrent uploads and analysis calls; each upload claim writes a distinct R2 key, and repeated analysis requests reuse the winning report. The pipeline rejects plaintext and integrity failures, decrypts valid objects, extracts text (or hands the image to the vision tier), asks the mid tier for a strict JSON list of biomarkers with reference ranges, and persists `lab_reports` and `biomarkers` rows. The coach can then reason about labs in chat.

## Privacy posture

* Health documents are validated by declared size, media type, and file signature, then encrypted before R2 storage with per-user keys derived via HKDF. AES-GCM additional authenticated data binds each object to its user, file ID, and media type; unencrypted or tampered objects are rejected during analysis.
* The worker only ever sends the model the minimal context a tool needs.
* Secrets live in Wrangler secrets, never in the repo.
* Lab summaries are framed as "discuss with your clinician", not diagnoses.
* A tested registry classifies every D1 table with `firebase_uid`; credentials, PKCE material, leases and storage keys are excluded or redacted from exports.
* Privacy archives are assembled in bounded encrypted R2 entries and verified again during authenticated download. Local archives cover the full registered SwiftData store plus photos/settings/widget state.
* Account deletion installs a global barrier before revoking Google access and deleting Vectorize, R2, D1 and Firebase data. Two empty sweeps catch operations that were already in flight. See [`privacy-export-deletion.md`](privacy-export-deletion.md).

## iOS app structure

```
Bite/Views/        Screen per folder (Today, Coach, Journal, Fitness, Biology, ...)
Bite/ViewModels/   Observable view models (chat state machine lives here)
Bite/Services/     HealthKit, API client, SSE parser, notifications, speech
Bite/Models/       SwiftData models + Codable DTOs shared with the worker
Bite/Design/       Design system: tokens, type scale, glass cards, motion
BiteWidgets/       Home Screen widgets + workout Live Activity
```

The chat UI renders **artifacts**: typed cards (food cart, workout, training plan, lab report, check in, charts) emitted by tools during a turn. `ArtifactRouterView` maps artifact types to SwiftUI cards, so a new tool with a new artifact only needs a card view and a router case.

# iOS presentation performance contract

Today, Biology, and Coach consume the same source-attributed health presentation. Their independent SwiftUI lifecycles must not produce three identical authenticated requests. `UnifiedHealthPresentationCache` therefore owns a short-lived process cache, isolated by authenticated user ID, and coalesces concurrent misses. Normal tab loads accept a value for 30 seconds; user-initiated retry explicitly bypasses the cached value. Failed refreshes are not cached, and the presentation model retains a previously loaded authoritative value.

Performance verification is deterministic: unit tests assert fetch counts for cache hits, concurrent misses, and forced refresh. They deliberately avoid wall-clock latency thresholds, which are unstable across CI and simulators. Runtime regressions should be investigated with the SwiftUI and Time Profiler instruments against a Release build; do not add timing assertions to the unit suite.
