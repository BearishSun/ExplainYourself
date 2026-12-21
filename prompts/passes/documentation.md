Read the documentation and comments the change adds or edits as someone who will use and maintain this code without having seen it written. This pass covers the API sections of the review and every comment in the changed code. Leave unchanged code alone.

- **Black box**: public documentation says what an API does, its inputs, outputs and errors, and how to call it. Flag documentation that explains how or why it works inside, unless the caller needs that to use it correctly (thread safety, ownership, complexity). Flag documentation that names a specific caller ("used by the importer"): an API should read as usable by anyone.
- **Wrong or stale**: documentation and comments that no longer match what the code does after the change: parameters, return values, units, defaults, error behavior, thread safety, ownership.
- **Missing**: a public declaration the change adds or alters without documentation of what it does, its inputs, its outputs and its errors. What has to be documented follows the surrounding code and the project instructions.
- **Noise**: documentation that only restates the name or the signature; comments that restate the code; comments that narrate the edit history ("previously", "changed to fix") or address the reviewer.
- **Hard to read**: documentation that has to be read twice: one sentence that carries several conditions, a roundabout phrase where the code has a term, steps of the implementation retold in order.

Tag findings `Docs`, or `Black box` for that rule. Almost all are low; use medium when documentation tells the caller something false that leads to wrong use. Quote the text you object to and write the comment as it should be.
