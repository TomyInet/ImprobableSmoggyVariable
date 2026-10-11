---
name: Mobile scanner orientation and face states
description: Natural camera orientation, mobile scanner constraints, and distinct facial-recognition UI states.
---

The unified scanner disables QR-library mirroring and prefers the environment camera with ideal 1280×720 constraints. Live previews and enrollment captures are vertically inverted, while submitted face images are EXIF-normalized and tested through native, 180°, 90°, and 270° orientations before landmarking. Empty frames return a distinct `no_face` state; “Face Not Recognized” is reserved for detected faces that fail confidence gates.

**Why:** mobile camera libraries can mirror previews, canvas capture can discard sensor orientation metadata, and an upside-down or poorly framed image can produce an unexplained zero-usable enrollment result.

**How to apply:** keep the preview and enrollment capture visually upright, normalize orientation before detection and embedding, require one confident face with visible landmarks and valid bounds, retain distinct no-face/multiple-face/unmatched/expired states, and return actionable guidance such as too close, too far, or face upright required.

Scanner flash Auto must ignore completely black camera frames and only enable the torch for a faint, non-black scene; explicit On and Off modes override Auto.

**Why:** a zero-brightness frame can mean the camera has not produced a usable exposure yet, and firing the torch in that state is unwanted behavior.

**How to apply:** keep the three modes visible in the scanner control, use separate on/off/auto state, and apply a lower brightness guard before Auto enables the torch.