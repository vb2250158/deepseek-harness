---
kind: upgrade-guide
description: "Custom Session projection adapters and model selection responses must now provide a Session cursor."
---

# Provide cursors for Session model selection

English | [中文](guide.zh.md)

## Change

Published Session types now carry cursors so the client can tell when its projection has caught up with an accepted model selection. Custom `ProjectionsFace` implementations now implement `seqOf(key)`. Custom providers and test doubles that construct `SessionSelectModelValue` now include `asOfSeq` with `selected`.

## Migration

1. In your `@deepseek-ai/dsh-api-session-controller/client` adapter, implement `ProjectionsFace.seqOf(key)` using the Host cursor associated with the value from `faceOf(key)`. Return `undefined` when the key has no value or its value is unsequenced.
2. If your integration constructs a successful `SessionSelectModelValue`, set `asOfSeq` to the Session log sequence through which the returned selection is current. For a newly committed selection, use the sequence of that event.
3. Type-check your integration. In a model-picker test, delay the projection until after the success response and confirm that the accepted choice remains visible when the older projection arrives and when the current projection catches up. Clients that only read `selected` can keep their existing code.
