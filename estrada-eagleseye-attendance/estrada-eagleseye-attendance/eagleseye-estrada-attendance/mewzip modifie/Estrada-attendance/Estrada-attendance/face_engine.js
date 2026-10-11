/**
 * InsightFace pipeline for the attendance system.
 * Detection: SCRFD-500M  (models/det_500m.onnx)
 * Recognition: MobileFaceNet w600k (models/w600k_mbf.onnx)
 *
 * Both models ship in the repository (buffalo_sc pack from InsightFace).
 * No Python, no native bindings — pure ONNX Runtime + sharp.
 *
 * Public API
 * ----------
 * loadModels()                                        → void (call once at startup)
 * detectLargestFace(imageBuffer)                      → { box, landmarks, score } | null
 * extractEmbedding(imageBuffer, landmarks?)           → Float32Array (512-d) | null
 * matchEmbedding(queryEmb, enrolledList, opts)        → { studentId, similarity, margin } | null
 * recognizeFace(imageBuffer, enrolledList, opts)      → { studentId, similarity, margin } | null
 *   enrolledList  = [{ studentId, descriptors: number[][] }, ...]
 *   opts.threshold (default 0.60)  – min cosine similarity to accept a match
 *   opts.margin   (default 0.10)   – min gap between top-1 and top-2 similarity
 */

'use strict';

const ort  = require('onnxruntime-node');
const sharp = require('sharp');
const path  = require('path');

// ── constants ──────────────────────────────────────────────────────────────
const MODEL_DIR    = path.join(__dirname, 'models');
const DET_SIZE     = 640;   // SCRFD input resolution (square)
const REC_SIZE     = 112;   // MobileFaceNet input resolution (square)
const NUM_ANCHORS  = 2;     // anchor points per cell (det_500m uses 2)
const STRIDES      = [8, 16, 32];
const SCORE_THRESH = 0.60;  // face detection confidence threshold
const NMS_IOU      = 0.40;  // IoU threshold for non-maximum suppression

// ArcFace canonical 5-point landmarks for the 112×112 aligned output.
// Order: left eye, right eye, nose tip, left mouth corner, right mouth corner.
const ARC_REF = [
    [38.2946, 51.6963],
    [73.5318, 51.5014],
    [56.0252, 71.7366],
    [41.5493, 92.3655],
    [70.7299, 92.2041],
];

// ── model sessions ─────────────────────────────────────────────────────────
let detSession = null;
let recSession = null;

async function loadModels() {
    if (detSession && recSession) return;
    [detSession, recSession] = await Promise.all([
        ort.InferenceSession.create(path.join(MODEL_DIR, 'det_500m.onnx'), {
            executionProviders: ['cpu'],
            graphOptimizationLevel: 'all',
        }),
        ort.InferenceSession.create(path.join(MODEL_DIR, 'w600k_mbf.onnx'), {
            executionProviders: ['cpu'],
            graphOptimizationLevel: 'all',
        }),
    ]);
    console.log('✅ InsightFace models loaded (SCRFD-500M + MobileFaceNet)');
}

// ── math helpers ───────────────────────────────────────────────────────────
function computeIoU(a, b) {
    const ix1 = Math.max(a[0], b[0]), iy1 = Math.max(a[1], b[1]);
    const ix2 = Math.min(a[2], b[2]), iy2 = Math.min(a[3], b[3]);
    const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
    const aa = (a[2] - a[0]) * (a[3] - a[1]);
    const ab = (b[2] - b[0]) * (b[3] - b[1]);
    return inter / (aa + ab - inter + 1e-10);
}

function nmsGreedy(boxes, scores) {
    const idx = scores.map((_, i) => i).sort((a, b) => scores[b] - scores[a]);
    const keep = [];
    for (const i of idx) {
        if (keep.some((j) => computeIoU(boxes[i], boxes[j]) > NMS_IOU)) continue;
        keep.push(i);
    }
    return keep;
}

/** Solve a 4×4 linear system Ax=b with Gauss-Jordan elimination. */
function solve4x4(A, b) {
    const n = 4;
    const M = A.map((row, i) => [...row, b[i]]);
    for (let col = 0; col < n; col++) {
        let maxR = col;
        for (let r = col + 1; r < n; r++)
            if (Math.abs(M[r][col]) > Math.abs(M[maxR][col])) maxR = r;
        [M[col], M[maxR]] = [M[maxR], M[col]];
        const piv = M[col][col];
        if (Math.abs(piv) < 1e-12) continue;
        for (let r = 0; r < n; r++) {
            if (r === col) continue;
            const f = M[r][col] / piv;
            for (let k = col; k <= n; k++) M[r][k] -= f * M[col][k];
        }
        for (let k = col + 1; k <= n; k++) M[col][k] /= piv;
        M[col][col] = 1;
    }
    return M.map((row, i) => row[n]);
}

/**
 * Estimate the similarity transform M (2×3, homogeneous) that maps
 * reference points (dst, e.g. ARC_REF in 112×112 space) to detected
 * landmark positions (src, in original image space).
 *
 * So:  src_i  ≈  M · [dst_i.x, dst_i.y, 1]ᵀ
 *
 * This is the "inverse mapping" needed for warpAffine:
 *   for each output pixel at dst coords, look up the src position.
 */
function estimateSimilarityTransform(src, dst) {
    const n = src.length;
    const A = [], rhs = [];
    for (let i = 0; i < n; i++) {
        const [dx, dy] = dst[i], [sx, sy] = src[i];
        A.push([ dx, -dy, 1, 0]);
        A.push([ dy,  dx, 0, 1]);
        rhs.push(sx, sy);
    }
    const AtA = [[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0]];
    const Atb = [0,0,0,0];
    for (let i = 0; i < A.length; i++) {
        for (let j = 0; j < 4; j++) {
            for (let k = 0; k < 4; k++) AtA[j][k] += A[i][j] * A[i][k];
            Atb[j] += A[i][j] * rhs[i];
        }
    }
    const [a, b, tx, ty] = solve4x4(AtA, Atb);
    // similarity: x' = a·x − b·y + tx,  y' = b·x + a·y + ty
    return [[a, -b, tx], [b, a, ty]];
}

/**
 * Bilinear-interpolation warp.
 * M maps each OUTPUT pixel (ox, oy) to a position in the INPUT image.
 *   ix = M[0][0]·ox + M[0][1]·oy + M[0][2]
 *   iy = M[1][0]·ox + M[1][1]·oy + M[1][2]
 */
async function warpBilinear(imageBuffer, M, outW = REC_SIZE, outH = REC_SIZE) {
    const { data, info } = await sharp(imageBuffer)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { width: W, height: H, channels: C } = info;
    const out = Buffer.alloc(outW * outH * 3, 127);   // grey fill

    for (let oy = 0; oy < outH; oy++) {
        for (let ox = 0; ox < outW; ox++) {
            const ix = M[0][0] * ox + M[0][1] * oy + M[0][2];
            const iy = M[1][0] * ox + M[1][1] * oy + M[1][2];
            if (ix < 0 || iy < 0 || ix >= W - 1 || iy >= H - 1) continue;
            const x0 = Math.floor(ix), y0 = Math.floor(iy);
            const wx = ix - x0, wy = iy - y0;
            for (let c = 0; c < 3; c++) {
                const v00 = data[(y0 * W + x0)           * C + c];
                const v10 = data[(y0 * W + x0 + 1)       * C + c];
                const v01 = data[((y0 + 1) * W + x0)     * C + c];
                const v11 = data[((y0 + 1) * W + x0 + 1) * C + c];
                out[(oy * outW + ox) * 3 + c] = Math.round(
                    v00 * (1 - wx) * (1 - wy) + v10 * wx * (1 - wy) +
                    v01 * (1 - wx) * wy       + v11 * wx * wy
                );
            }
        }
    }
    // Encode the intermediate crop. The next preprocessing stage receives an
    // image buffer, not raw RGB bytes.
    return sharp(out, { raw: { width: outW, height: outH, channels: 3 } }).png().toBuffer();
}

// ── image preprocessing ───────────────────────────────────────────────────
async function prepareDetInput(imgBuf) {
    const { data, info } = await sharp(imgBuf)
        .resize(DET_SIZE, DET_SIZE, { fit: 'fill', kernel: 'lanczos3' })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
    const { width: origW, height: origH } = await sharp(imgBuf).metadata();
    const f32 = new Float32Array(3 * DET_SIZE * DET_SIZE);
    for (let c = 0; c < 3; c++)
        for (let i = 0; i < DET_SIZE * DET_SIZE; i++)
            f32[c * DET_SIZE * DET_SIZE + i] = (data[i * 3 + c] - 127.5) / 128.0;
    return { tensor: f32, scaleX: DET_SIZE / (origW || DET_SIZE), scaleY: DET_SIZE / (origH || DET_SIZE) };
}

async function prepareRecInput(faceBuf) {
    const { data } = await sharp(faceBuf)
        .resize(REC_SIZE, REC_SIZE, { fit: 'fill', kernel: 'lanczos3' })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
    const f32 = new Float32Array(3 * REC_SIZE * REC_SIZE);
    for (let c = 0; c < 3; c++)
        for (let i = 0; i < REC_SIZE * REC_SIZE; i++)
            f32[c * REC_SIZE * REC_SIZE + i] = (data[i * 3 + c] - 127.5) / 128.0;
    return f32;
}

// ── anchor generation ─────────────────────────────────────────────────────
function makeAnchorCenters(stride) {
    const n = Math.floor(DET_SIZE / stride);
    const out = [];
    for (let y = 0; y < n; y++)
        for (let x = 0; x < n; x++)
            for (let a = 0; a < NUM_ANCHORS; a++)
                out.push([(x + 0.5) * stride, (y + 0.5) * stride]);
    return out;
}

const ANCHOR_CENTERS = Object.fromEntries(STRIDES.map(s => [s, makeAnchorCenters(s)]));

// Output name groups for each stride (from empirical model inspection)
const STRIDE_OUTPUTS = [
    { stride: 8,  scores: '443', bboxes: '446', lms: '449' },
    { stride: 16, scores: '468', bboxes: '471', lms: '474' },
    { stride: 32, scores: '493', bboxes: '496', lms: '499' },
];

// ── face detection ────────────────────────────────────────────────────────
/**
 * Run SCRFD on an image buffer.
 * Returns an array of { box:[x1,y1,x2,y2], landmarks:[[x,y]×5], score } objects.
 */
async function detectFaces(imgBuf) {
    if (!detSession) throw new Error('Models not loaded — call loadModels() first');
    const { tensor, scaleX, scaleY } = await prepareDetInput(imgBuf);
    const t = new ort.Tensor('float32', tensor, [1, 3, DET_SIZE, DET_SIZE]);
    const out = await detSession.run({ 'input.1': t });

    let allDetections = [];
    for (const { stride, scores: sName, bboxes: bName, lms: lName } of STRIDE_OUTPUTS) {
        const centers = ANCHOR_CENTERS[stride];
        const scoreData = out[sName].data;
        const bboxData  = out[bName].data;
        const lmsData   = out[lName].data;

        for (let i = 0; i < centers.length; i++) {
            // SCRFD's ONNX export already emits sigmoid probabilities. Do not
            // apply sigmoid a second time: that would turn low scores into
            // ~0.50 and create false face detections.
            const score = scoreData[i];
            if (score < SCORE_THRESH) continue;
            const [cx, cy] = centers[i];
            const x1 = (cx - bboxData[i * 4 + 0] * stride) / scaleX;
            const y1 = (cy - bboxData[i * 4 + 1] * stride) / scaleY;
            const x2 = (cx + bboxData[i * 4 + 2] * stride) / scaleX;
            const y2 = (cy + bboxData[i * 4 + 3] * stride) / scaleY;
            const landmarks = [];
            for (let k = 0; k < 5; k++) {
                landmarks.push([
                    (cx + lmsData[i * 10 + k * 2]     * stride) / scaleX,
                    (cy + lmsData[i * 10 + k * 2 + 1] * stride) / scaleY,
                ]);
            }
            allDetections.push({ score, box: [x1, y1, x2, y2], landmarks });
        }
    }

    if (allDetections.length === 0) return [];

    const boxes  = allDetections.map(d => d.box);
    const scores = allDetections.map(d => d.score);
    const kept   = nmsGreedy(boxes, scores);
    return kept.map(i => allDetections[i]);
}

/**
 * Conservative near-frontal pose gate using SCRFD's five landmarks.
 * Eye/nose/mouth symmetry rejects profiles and strong side angles before
 * recognition is attempted. This is intentionally a gate, not an identity
 * decision: uncertain pose must result in "Face Not Recognized".
 */
function isFrontalFace(landmarks, opts = {}) {
    if (!Array.isArray(landmarks) || landmarks.length !== 5) return { frontal: false, reason: 'missing_landmarks' };
    const [leftEye, rightEye, nose, leftMouth, rightMouth] = landmarks;
    const eyeMidX = (leftEye[0] + rightEye[0]) / 2;
    const mouthMidX = (leftMouth[0] + rightMouth[0]) / 2;
    const eyeDistance = Math.max(1, Math.abs(rightEye[0] - leftEye[0]));
    const mouthWidth = Math.max(1, Math.abs(rightMouth[0] - leftMouth[0]));
    const eyeRoll = Math.abs(rightEye[1] - leftEye[1]) / eyeDistance;
    const noseOffset = Math.abs(nose[0] - eyeMidX) / eyeDistance;
    const mouthOffset = Math.abs(mouthMidX - eyeMidX) / eyeDistance;
    const maxEyeRoll = opts.maxEyeRoll ?? 0.20;
    const maxNoseOffset = opts.maxNoseOffset ?? 0.22;
    const maxMouthOffset = opts.maxMouthOffset ?? 0.28;
    const minMouthEyeRatio = opts.minMouthEyeRatio ?? 0.42;
    const frontal = eyeRoll <= maxEyeRoll
        && noseOffset <= maxNoseOffset
        && mouthOffset <= maxMouthOffset
        && (mouthWidth / eyeDistance) >= minMouthEyeRatio;
    return {
        frontal,
        reason: frontal ? null : 'face_not_frontal',
        eyeRoll,
        noseOffset,
        mouthOffset,
        mouthEyeRatio: mouthWidth / eyeDistance,
    };
}

/**
 * Validate the geometry needed for a reliable aligned face crop.
 * SCRFD can return a score while landmarks are partially outside the box or
 * while a sensor rotation makes the box unusably distorted. Keep this check
 * separate from identity matching so enrollment can explain rejected frames.
 */
function validateFaceDetection(detection, imageMeta = {}) {
    if (!detection || !Array.isArray(detection.box) || detection.box.length !== 4) {
        return { valid: false, reason: 'face_bounds_missing' };
    }
    const [x1, y1, x2, y2] = detection.box.map(Number);
    const width = x2 - x1;
    const height = y2 - y1;
    if (![x1, y1, x2, y2, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
        return { valid: false, reason: 'face_bounds_invalid' };
    }
    if (!Array.isArray(detection.landmarks) || detection.landmarks.length !== 5
        || detection.landmarks.some((point) => !Array.isArray(point) || point.length < 2
            || !Number.isFinite(Number(point[0])) || !Number.isFinite(Number(point[1])))) {
        return { valid: false, reason: 'landmarks_not_visible', width, height };
    }

    const aspectRatio = width / height;
    if (aspectRatio < 0.55 || aspectRatio > 1.65) {
        return { valid: false, reason: 'face_shape_invalid', width, height, aspectRatio };
    }

    const marginX = width * 0.20;
    const marginY = height * 0.20;
    const landmarksInBounds = detection.landmarks.every(([x, y]) =>
        x >= x1 - marginX && x <= x2 + marginX && y >= y1 - marginY && y <= y2 + marginY
    );
    if (!landmarksInBounds) {
        return { valid: false, reason: 'landmarks_not_visible', width, height, aspectRatio };
    }

    const imageWidth = Number(imageMeta.width);
    const imageHeight = Number(imageMeta.height);
    if (imageWidth > 0 && imageHeight > 0) {
        const widthCoverage = width / imageWidth;
        const heightCoverage = height / imageHeight;
        if (widthCoverage > 0.86 || heightCoverage > 0.86) {
            return { valid: false, reason: 'too_close', width, height, aspectRatio, widthCoverage, heightCoverage };
        }
        if (widthCoverage < 0.10 || heightCoverage < 0.10) {
            return { valid: false, reason: 'too_far', width, height, aspectRatio, widthCoverage, heightCoverage };
        }
    }

    return { valid: true, reason: null, width, height, aspectRatio };
}

/**
 * Detect the single largest (highest-area) face in the image.
 * Returns null if no face meets the confidence threshold.
 */
async function detectLargestFace(imgBuf) {
    const dets = await detectFaces(imgBuf);
    if (dets.length === 0) return null;
    return dets.reduce((best, d) => {
        const area = (d.box[2] - d.box[0]) * (d.box[3] - d.box[1]);
        const bestArea = (best.box[2] - best.box[0]) * (best.box[3] - best.box[1]);
        return area > bestArea ? d : best;
    });
}

/**
 * Normalize camera/sensor orientation before landmarking.
 *
 * Mobile camera frames may be missing EXIF orientation after canvas capture,
 * or may arrive mounted at 90°/180°. Try the EXIF-normalized image first,
 * then explicit rotations. A candidate is accepted only when it contains
 * exactly one confident, geometrically valid, near-frontal face.
 */
async function detectFacesWithOrientation(imgBuf, { minScore = 0.70 } = {}) {
    const exifNormalized = await sharp(imgBuf).rotate().toBuffer();
    const candidates = [
        { name: 'native', makeBuffer: async () => exifNormalized },
        { name: 'rotate-180', makeBuffer: () => sharp(exifNormalized).rotate(180).toBuffer() },
        { name: 'rotate-90', makeBuffer: () => sharp(exifNormalized).rotate(90).toBuffer() },
        { name: 'rotate-270', makeBuffer: () => sharp(exifNormalized).rotate(270).toBuffer() },
    ];

    let best = null;
    for (const candidate of candidates) {
        const buffer = await candidate.makeBuffer();
        const detections = await detectFaces(buffer);
        const imageMeta = await sharp(buffer).metadata();
        const annotated = detections.map((d) => ({
            ...d,
            validation: validateFaceDetection(d, imageMeta),
            pose: isFrontalFace(d.landmarks),
        }));
        const strongest = annotated.slice().sort((a, b) => b.score - a.score)[0] || null;
        const accepted = annotated.find((d) =>
            detections.length === 1
            && d.score >= minScore
            && d.validation.valid
            && d.pose.frontal
        );

        if (accepted) {
            return {
                buffer,
                orientation: candidate.name,
                detections: annotated,
                selected: accepted,
                imageMeta,
                reason: null,
            };
        }

        const candidateRank = strongest
            ? (strongest.score * 10)
                + (detections.length === 1 ? 2 : 0)
                + (strongest.validation.valid ? 1 : 0)
            : -1;
        if (!best || candidateRank > best.rank) {
            best = {
                buffer,
                orientation: candidate.name,
                detections: annotated,
                // A fallback detection is diagnostic only. Never expose it as
                // selected unless it passed every quality gate above.
                selected: null,
                imageMeta,
                rank: candidateRank,
                reason: detections.length === 0
                    ? 'no_face'
                    : (detections.length > 1
                        ? 'multiple_faces'
                        : (strongest.validation.valid
                            ? (strongest.pose.frontal ? 'face_not_usable' : strongest.pose.reason)
                            : strongest.validation.reason)),
            };
        }
    }

    return best || {
        buffer: exifNormalized,
        orientation: 'native',
        detections: [],
        selected: null,
        imageMeta: await sharp(exifNormalized).metadata(),
        rank: -1,
        reason: 'no_face',
    };
}

// ── face recognition ──────────────────────────────────────────────────────
/**
 * Align and warp a detected face to the canonical 112×112 space,
 * then extract a 512-d L2-normalized embedding with MobileFaceNet.
 *
 * @param {Buffer}   imgBuf     – original full image
 * @param {number[][]} landmarks – 5-point landmarks from detectFaces()
 *                                 (pass null to skip alignment → raw crop)
 * @returns {Float32Array | null}
 */
async function extractEmbedding(imgBuf, landmarks = null) {
    if (!recSession) throw new Error('Models not loaded — call loadModels() first');

    let faceBuf;
    if (landmarks && landmarks.length === 5) {
        // Proper ArcFace-aligned warp using the 5-point Umeyama transform.
        const M = estimateSimilarityTransform(landmarks, ARC_REF);
        faceBuf = await warpBilinear(imgBuf, M, REC_SIZE, REC_SIZE);
    } else {
        // Fallback: resize the whole image (use when landmarks unavailable)
        faceBuf = await sharp(imgBuf)
            .resize(REC_SIZE, REC_SIZE, { fit: 'fill', kernel: 'lanczos3' })
            .removeAlpha()
            .toBuffer();
    }

    const recInput = await prepareRecInput(faceBuf);
    const t = new ort.Tensor('float32', recInput, [1, 3, REC_SIZE, REC_SIZE]);
    const out = await recSession.run({ 'input.1': t });
    const raw = out['516'].data;  // [1, 512]

    // L2-normalize
    let norm = 0;
    for (const v of raw) norm += v * v;
    norm = Math.sqrt(norm);
    const emb = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i++) emb[i] = raw[i] / (norm + 1e-10);
    return emb;
}

/**
 * Cosine similarity between two vectors.
 * Both should be L2-normalised (then this equals the dot product).
 */
function cosineSimilarity(a, b) {
    let dot = 0;
    for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
    return dot;  // already normalized → range [−1, 1]
}

/**
 * Match a query embedding against a list of enrolled students.
 * For each student, find their BEST (highest-similarity) descriptor.
 * Then accept only if:
 *   1. best_similarity ≥ threshold
 *   2. gap between top-1 and top-2 students ≥ margin   (sibling / look-alike guard)
 *
 * @param {Float32Array} queryEmb
 * @param {Array<{studentId:string, descriptors:number[][]}>} enrolledList
 * @param {{ threshold?:number, margin?:number }} opts
 * @returns {{ studentId:string, similarity:number, margin:number } | null}
 */
function matchEmbedding(queryEmb, enrolledList, { threshold = 0.40, margin = 0.07 } = {}) {
    if (!enrolledList || enrolledList.length === 0) return null;

    const results = [];
    for (const enr of enrolledList) {
        if (!enr.descriptors || enr.descriptors.length === 0) continue;
        let best = -Infinity;
        for (const desc of enr.descriptors) {
            if (!desc || desc.length !== queryEmb.length) continue;
            const sim = cosineSimilarity(queryEmb, desc instanceof Float32Array ? desc : new Float32Array(desc));
            if (sim > best) best = sim;
        }
        if (!Number.isFinite(best)) continue;
        results.push({ studentId: enr.studentId, similarity: best });
    }

    if (results.length === 0) return null;
    results.sort((a, b) => b.similarity - a.similarity);

    const top    = results[0];
    const second = results[1] ? results[1].similarity : -1;
    const gap    = top.similarity - second;

    console.log(`[FACE-MATCH] top="${top.studentId}" sim=${top.similarity.toFixed(4)} margin=${gap.toFixed(4)} threshold=${threshold}`);

    if (top.similarity < threshold) return null;
    if (gap < margin)              return null;
    return { studentId: top.studentId, similarity: top.similarity, margin: gap };
}

// ── combined one-shot API ─────────────────────────────────────────────────
/**
 * Convenience function: detect + align + embed + match in one call.
 * Returns the match result or null (no face / low confidence / ambiguous).
 *
 * @param {Buffer} imgBuf
 * @param {Array}  enrolledList  same format as matchEmbedding
 * @param {object} opts          threshold, margin
 */
async function recognizeFace(imgBuf, enrolledList, opts = {}) {
    const det = await detectLargestFace(imgBuf);
    if (!det) return null;
    const emb = await extractEmbedding(imgBuf, det.landmarks);
    if (!emb) return null;
    const match = matchEmbedding(emb, enrolledList, opts);
    return match ? { ...match, detectionScore: det.score } : null;
}

// ── server-side similarity threshold (defence-in-depth) ──────────────────
// InsightFace cosine similarity is a score, not an identity probability.
// These deliberately conservative defaults favor "not recognized" over a
// wrong attendance mark. They can be tuned without changing application code.
const FACE_MATCH_THRESHOLD_SERVER = Number(process.env.FACE_MATCH_THRESHOLD || 0.60);
const FACE_MATCH_MARGIN_SERVER = Number(process.env.FACE_MATCH_MARGIN || 0.10);

module.exports = {
    loadModels,
    detectLargestFace,
    detectFaces,
    detectFacesWithOrientation,
    extractEmbedding,
    matchEmbedding,
    isFrontalFace,
    validateFaceDetection,
    recognizeFace,
    cosineSimilarity,
    FACE_MATCH_THRESHOLD_SERVER,
    FACE_MATCH_MARGIN_SERVER,
};
