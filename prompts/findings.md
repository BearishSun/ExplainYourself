- tag: the tag of the rule the finding belongs to, as written in the rules, or a short name for the kind of problem, such as "Bug".
- severity: how serious the finding is.
  - critical: an obvious break. The code is wrong and will misbehave: a bug, a crash, undefined behavior, a race, a leak, lost or corrupted data, a broken build, callers that no longer work.
  - medium: a real problem that breaks nothing today: performance, API and architecture problems, risky edge cases.
  - low: documentation, naming, duplication, dead code and other problems of style.
  Between two levels, take the lower one unless you are sure.
- text: name the file and function, say why it is a problem, and give the cleaner alternative in one sentence. Markdown, one or two sentences.
- A finding with the tag `Read` and the severity critical reports no problem: it asks the human to read the code themselves, and its text says why in one sentence. The human reads the public API and the code with critical or medium findings, and accepts the rest of the implementation on the word of automated review. Add a `Read` finding to implementation code they should not accept that way: code that is hard to get right and costly when wrong (concurrency, lifetimes, memory, ordering, stored formats), code at the heart of the change that the rest depends on, and code you could not fully verify. Keep these rare: a few sections of a large change set, and none in most small ones. Never use `Read` for a problem you found: report the problem under its own tag and severity.
