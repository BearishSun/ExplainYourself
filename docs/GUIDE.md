# ExplainYourself guide

Details of every feature. The [README](../README.md) has the short version.

## Setup

The status bar entry **Claude** shows the Claude account in use. Click it, or the account icon in the Review view title bar, to install the Claude Code CLI or to sign in with your Claude subscription (`claude auth login --claudeai` runs in a terminal).

On first start the extension asks to enable `diffEditor.codeLens`. VS Code hides CodeLenses in diff editors unless that setting is on, and the **Stage hunk** buttons are CodeLenses.

Diffs open in VS Code's own diff editor, so syntax highlighting, editing, and VSCodeVim keep working.

## Using the review

1. Open the **ExplainYourself** view in the activity bar. It uses the workspace repository, or **Open Repository…** picks any folder.
2. **Changes** lists staged files, unstaged files, and untracked files. Click a file to open its diff: index ↔ working tree for unstaged files, HEAD ↔ index for staged files.
3. Stage while you read:
   - **Stage hunk** CodeLens above each change, or **Unstage hunk** in the HEAD ↔ index diff.
   - `Ctrl+Alt+S` stages the selected lines. With no selection, it stages the hunk under the cursor. In the HEAD ↔ index diff it unstages instead. VSCodeVim visual-mode selections work.
   - `Ctrl+Alt+Z` undoes the last stage or unstage. `Ctrl+Alt+Y` redoes it. Undo covers hunks, lines, files, sections, and categories.
   - The inline (+) and (−) buttons in **Changes** stage and unstage whole files.
4. **Generate review** asks Claude to categorize the change set (HEAD → working tree, including untracked files). The **Review** view then shows:
   - a progress grid at the top, like a disk defragmenter: one square per section, filling the panel width over up to six rows. When sections are too many for that, neighbouring squares merge. A square has the color of its section's size pill (a merged square, that of its largest section): faint while the section has unstaged changes, solid once they are all staged. Click a square to open its section;
   - a one-line title and a short overview of the change set;
   - the categories, collapsed when a new review arrives; per category: a size pill with the number of changed lines in its sections (green up to 50, amber up to 150, red up to 400, magenta above), what the code did before, what it does now, and **Check**: review findings that span several sections (see [Review rules](#review-rules));
   - categories and sections from the easiest to review to the hardest: short mechanical changes and pure removals first, then ordinary logic, and code where mistakes hide (concurrency, lifetimes, error handling) last, so the hardest parts come when only a few remain. A section that needs another one to make sense comes after it. Tests always get their own category, last;
   - moved code called out: when code moved to another file, came with a renamed file, or moved within its file, its summary says where it came from and whether it moved unchanged; when it also changed, the summary names each change, so you can read those and skip the rest. The old and new places are grouped, so you can jump between them. Code that only moved counts as an easy change;
   - per section: the region of code to read, with a summary, a size pill, and a **Stage** button that stages every change inside it. A method whose implementation is longer than 30 lines always gets a section of its own. The pill follows the section name and shows the number of changed lines in the section: green up to 10, amber up to 30, red up to 80, magenta above. A warning icon after the pill marks a section with review findings; hover over it to read them;
   - **Not covered by the review**: changes that no section covers, so nothing slips through. Coverage is checked line by line, also in new files, so the part of a change that a section's range cuts off counts too. Whitespace-only changes, and small changes (up to five lines of code) at most two lines from a section, belong to the nearest section of their file instead: the section shows **+N nearby**, and staging it stages them too. **Stage all** next to the heading stages exactly the listed changes as one undo step. After writing a review, the agent is asked once to cover what it left out (see [Where the context comes from](#where-the-context-comes-from)), so this list is usually empty.
5. In the diff, section summaries appear as collapsible threads above each section, with two buttons in their title: **Elaborate** and **Stage**, always in the same place. A section of removed code only has its comment just above the removed code, with the line before the removal in between. A section that covers a method longer than 60 lines also gets a short **Note** above each distinct part of the method, such as argument checks, the main loop, or cleanup. Notes appear only in the diff, not in the panel. **Elaborate** asks for a more detailed explanation, for example of a long method: Claude continues the review session, rewrites the summary with more detail on what changed and why, sharpens the notes and adds notes where the code is hard to follow. It explains rather than judges, and the result replaces the section's summary and notes. One explanation runs at a time; cancel it from its notification.
6. The agent groups sections that show parts of one entity, such as a method's declaration in a header and its definition in the source file. In a diff, `Ctrl+Alt+O` jumps to the next section of the group, and the summary above a grouped section links its partners. Section cards in the panel link them too.
7. Clicking a section always opens it as a diff. Mostly rewritten code can be easier to read as two complete versions: **Old ↔ New** on a section with an old version opens the HEAD version read-only on the left and the working tree file on the right, both scrolled to the section and without diff markup. **Diff** switches back, and the editor title bar has the same switch. The right side is the real file, so editing and `Ctrl+Alt+S` work there.

The Review view title bar holds **Undo**, **Redo**, the inline ⇄ side-by-side switch, the Claude account, and **Settings**. **Settings** is a checklist of every on/off setting: VS Code's changed-line and changed-word colors, the summaries in diffs and whether they start expanded, section highlights, the Stage hunk CodeLenses, **Plain Old ↔ New** (no highlights, summaries or CodeLenses in the comparison), staging from plain editors, jumping to the next section after staging, and asking which session to fork. The gear in its title opens the remaining settings, such as the model, the claude and git paths and the diff algorithm.

## Updating the review

**Update review** re-reviews only the code that changed since the review was written. Saving a review keeps a copy of every changed file (`.git/explainyourself/snapshots`), and the update diffs each copy against the current file:

- sections that no edit touches keep their text, and their positions move with the edits;
- sections that an edit touches go to the agent, with the edits and the current diff around them;
- edited code that no section covers, and that differs from HEAD, goes to the agent as new code;
- files that left the change set lose their sections;
- files that joined the change set, changed through a new commit, or have no copy are reviewed again in full.

The extension writes this to `.git/explainyourself/update.md` and resumes the review agent's own session (`claude -p --resume`), so the agent already knows the rest of the change set. The agent returns only the sections and categories that change, by id, and the extension merges them into the review. When the edits touch no reviewed code and add no new code, the update moves the positions without running the agent. If the review session no longer exists, a new agent updates the review from `review.json`. **Full regenerate** reviews the whole change set again.

## Review rules

Besides explaining the changes, the agent reports what a careful reviewer would push back on. Each finding starts with the tag of the rule it breaks:

- architecture: **Black box**, **Leaky API**, **Separation**, **Layering**, **Generalization**, **Bolted on**, **Consistency**;
- code smells: **Hack**, **Duplication**, **Docs**, **Performance**, **Smell**;
- **Risk** for risky edge cases and changed behavior, after the rest;
- **Convention** for changes that break the repository's own instructions.

A finding about one section appears on that section: as the warning icon in the panel, and under **Check** in its summary in the diff. Findings that span sections appear under the category's **Check**.

The agent also reads the instruction files for coding agents that apply to the changed files: `CLAUDE.md`, `AGENTS.md` and `.claude/CLAUDE.md` in the repository root and in every directory on the way to a changed file.

The rules are a Markdown file you can edit. **Rules** in the panel, or **ExplainYourself: Edit Review Rules**, opens it, creating it with the default rules first. The agent uses the first of these that exists:

1. `.explainyourself/review-rules.md` in the repository, shared with everyone who works on it;
2. `~/.explainyourself/review-rules.md`, your own rules for all repositories;
3. the built-in defaults.

Write each rule as a bullet that starts with its tag in bold, such as `- **Naming**: …`.


## When files change after the review

Section ranges and notes stay on their code when the file changes later, whether you type in VS Code or another tool rewrites the file. Saving a review keeps a copy of each file that has sections (`.git/explainyourself/snapshots`). The extension diffs that copy against the current text, the unsaved editor content included, and moves each position with its line:

- lines added or removed above a section shift it;
- lines added or removed inside a section grow or shrink it;
- when the first or last line of a section was rewritten, the section starts or ends at the rewritten code;
- a note on a rewritten line moves to the start of the rewrite.

Only positions move: summaries and notes still describe the code as it was. **Update review** re-reviews the sections that the edits touch.

## Submodules

By default a submodule is one entry: its commit pointer. To review the changes inside it, click **▾** next to **Generate review** or **Update review** and check the submodule. **ExplainYourself: Select Submodules to Review…** does the same from the command palette. The list shows every submodule, including nested ones, and marks those with changes.

A selected submodule joins the workspace:

- its changed files appear in **Changes** and in the review under their full paths, such as `Platform/PS5/Source/Device.cpp`;
- staging a hunk, a selection, a section, or a file writes to the submodule's own index; a step that touches several repositories undoes as one;
- its pointer entry in the parent disappears while only its content changed; after a new commit inside the submodule, the pointer change shows again, and staging it stages that commit.

The choice is saved in `.git/explainyourself/settings.json` and recorded in the review, so it carries over to later reviews. **Update review** re-reviews the files of newly selected submodules and drops sections of submodules you deselect.

## Where the context comes from

The review is written for a reviewer who has never seen the code. Claude gets the most context from the session that wrote the code. **Generate review** searches recent Claude Code transcripts (`~/.claude/projects`) for the sessions that wrote the uncommitted code, and asks which one to fork (`claude -p --resume <id> --fork-session`), so the reviewer agent inherits the whole conversation. The original session is not modified. A session ranks by how many of the added lines it wrote, not by how often it touched the files, so a session whose edits are long committed ranks last. Edits of the session's subagents count too, and so do lines it wrote outside the repository, such as a draft copied in later or a script that generates the code. The list ends with **New agent**: it starts without a session, receives the matching transcripts, and greps them for intent and requirements. Turn off `explainYourself.askForSession` to skip the question: the best match is forked when it wrote any of the lines, otherwise a new agent starts.

After the agent returns the review, the extension checks that its sections cover every changed line. If some lines have none, the review is shown right away, and the same agent session continues in the background with only those lines (`coverage.md`, next to the review): it extends a neighbouring section or adds new ones, which then appear in the panel. A one-line bar above the review shows the pass; expand it for the log, or cancel it to keep the review as it is. This happens once; anything still uncovered is listed under **Not covered by the review**.

Review agents use Sonnet 5.5 (`claude-sonnet-5-5`) unless `explainYourself.model` says otherwise; choose the model under **▾** next to **Generate review** or **Update review**. Below the buttons, the panel shows the chosen model. The panel shows the model and the cost of the review. Runs that resume or fork a session report the session's whole cost, so for those the extension estimates the run's share from its token counts and shows it with ≈.

Agents run read-only: `Read`, `Grep`, `Glob`, and read-only git commands. The review is stored in `.git/explainyourself/review.json`, next to the annotated diff the agent reads (`changes.txt`) and the last prompt sent to Claude (`prompt.md`; open it with the **Prompt** link in the panel or **ExplainYourself: Show Last Prompt Sent to Claude**).

## Settings

| Setting | Default | |
| --- | --- | --- |
| `explainYourself.model` | `claude-sonnet-5-5` | Model for review generation, updates and explanations, e.g. `opus`. Empty: the Claude Code default. Also under **▾** next to the Generate button. |
| `explainYourself.claudePath` | (auto) | Path to `claude`. |
| `explainYourself.sessionSearchDays` | 14 | How far back to search session transcripts. |
| `explainYourself.askForSession` | on | Before generating a review, choose the session to fork, or a new agent. |
| `explainYourself.diffAlgorithm` | `histogram` | Diff algorithm for hunks. |
| `explainYourself.showSummaries`, `summariesExpanded`, `codeLens` | on | Display options. |
| `explainYourself.jumpToNextSection` | on | After staging a section, open the next section that still has unstaged changes. Its **Stage** button opens where the last one was, in the diff and in the panel, so repeated clicks stage one section after another. |
| `explainYourself.highlightSections` | on | Shade the lines each section covers in diffs, with a thin bar along their left edge. The colors are the `explainYourself.sectionBackground` and `explainYourself.sectionBorder` theme colors. |
| `explainYourself.plainCompare` | off | No summaries or CodeLenses in Old ↔ New. |
| `explainYourself.stageFromEditors` | off | Also allow `Ctrl+Alt+S` and hunk CodeLenses in plain editors. |

## How staging stays fast

Line and hunk staging does not run `git apply`. The extension rebuilds the index blob in-process from the cached `git diff -U0` output and writes the loose object itself. It then runs a single `git update-index --index-info`. The remaining diff is also computed in-process and shown before git finishes writing. In the integration test the diff view updates about 8 ms after the stage command, and the git write completes about 70 ms after it. Undo and redo restore the recorded index entries and show the remembered diffs the same way. The cached diff is used only while the index and the file are unchanged on disk (mtime and size); otherwise the extension asks git again.

## Development

```bash
npm test                   # unit tests against temporary git repositories
npm run test:integration   # runs the extension in a separate VS Code instance with a throwaway profile
node scripts/e2e-generate.js sonnet   # real review generation on a scratch repository (uses your Claude account)
```

`src/core` has no VS Code dependency: git access, diff parsing, staging, the session finder, the prompt, and the agent runner. `src/ui` holds the VS Code integration.

## Publishing

1. Create a publisher at https://marketplace.visualstudio.com/manage and put its ID in `publisher` in `package.json`.
2. Create an Azure DevOps personal access token with the **Marketplace (Manage)** scope, for all accessible organizations.
3. Run `npx vsce login <publisher>` and paste the token.
4. Run `npm run publish`. Later releases: `npm run publish -- patch` (or `minor`, `major`) raises the version and publishes.

For VSCodium, Cursor and other editors that use Open VSX: create an account and token at https://open-vsx.org, then run `npx ovsx publish explain-yourself-<version>.vsix -p <token>`.
