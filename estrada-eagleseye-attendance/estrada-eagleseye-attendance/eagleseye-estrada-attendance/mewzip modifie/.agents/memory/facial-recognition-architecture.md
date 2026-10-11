---
name: Facial recognition attendance method architecture
description: Server-side InsightFace/SCRFD recognition, strict confidence gates, and one-use attendance authorization tokens.
---

Facial recognition uses InsightFace's MobileFaceNet recognition model plus SCRFD detection through ONNX Runtime and Sharp on the server. The browser only captures camera frames; it never computes or submits an identity embedding. Recognition and enrollment require a conservative near-frontal landmark pose gate.

**Why:** the accuracy requirement prioritizes rejecting uncertain faces over maximizing recognition rate. Server-side processing provides one consistent model path, strict cosine-similarity and top-two margin gates, multiple enrollment samples per Student ID/LRN, and auditable confidence logs. The prior face-api.js client matcher was retired.

**How to apply:** the unified scanner reuses the camera stream opened by `html5-qrcode`. QR decoding remains independent and immediate. Face frames are throttled and sent to `/api/facial/recognize`; SCRFD requires exactly one sufficiently confident face, the five landmarks must be near-frontal, InsightFace compares its 512D normalized embedding against enrolled samples, and a match requires both `FACE_MATCH_THRESHOLD` (default 0.60) and `FACE_MATCH_MARGIN` (default 0.10). A successful result returns a short-lived, one-use server token tied to the organization and Student ID/LRN; `/api/scan` rejects Face Recognition requests without that token. Uncertain, side-facing, multiple-face, low-detection, and tied-match cases return “Face Not Recognized” and never mark attendance.

Enrollment is admin-only (`cruz`, `comia`, `lorzano`) and requires at least three clear camera samples. Each sample is detected/aligned/embedded server-side; near-duplicate samples against another enrolled Student ID/LRN are rejected. Recognition attempts log detection score, similarity, margin, threshold, result, and linked Student ID when matched.

Fuzzy name matching remains separate and only applies to roster/QR/manual lookup. It must never be used to identify a face. Daily Discord summaries read the latest attendance history per Student ID/LRN so an Absent → Late override replaces the prior status instead of creating duplicates.

Fuzzy name matching (`fastest-levenshtein`) lives in `findStudentInSheets` as a fallback after exact match fails: single best candidate auto-resolves (flagged `fuzzyMatched`), tied/multiple close candidates return `{ ambiguous: true, candidates }` instead of guessing — callers (scan, override, bulk-override) must check for `.ambiguous` and never silently apply a guessed match.
