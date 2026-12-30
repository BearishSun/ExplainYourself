# ExplainYourself guide

Details of every feature. The [README](../README.md) has the short version.

## Setup

The status bar entry **Claude** shows the Claude account in use, and the Review panel shows it with its profile ("default", or "work" for `~/.claude-work`; see [Where the context comes from](#where-the-context-comes-from)). Click it, or the account icon in the Review view title bar, to install the Claude Code CLI or to sign in with your Claude subscription (`claude auth login --claudeai` runs in a terminal).

The entry also shows Codex (see [Codex](#codex)) when its CLI is installed, and its menu signs in and out of each agent separately (`codex login` for Codex).

On first start the extension asks to enable `diffEditor.codeLens`. VS Code hides CodeLenses in diff editors unless that setting is on, and the **Stage hunk** buttons are CodeLenses.

Diffs open in VS Code's own diff editor, so syntax highlighting, editing, and VSCodeVim keep working.

## Using the review

1. Open the **ExplainYourself** view in the activity bar. It uses the workspace repository, or what this workspace reviewed last. **Change…** next to the repository name picks another repository or a Perforce changelist. A window without a folder reopens the repository used last in any window.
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
   - categories from the easiest to review to the hardest: short mechanical changes and pure removals first, then ordinary logic, and code where mistakes hide (concurrency, lifetimes, error handling) last, so the hardest parts come when only a few remain. Tests always get their own category, last;
   - generated files, those with `.generated.` in their name such as `B3DMesh.generated.cs`, in a category of their own after the tests, with one section per file so that you can stage them. No agent reviews them: the review, its passes and the deep check do not see their content;
   - in each category, the public API and architecture first, then the implementation from the bottom up: functions that call no other changed function and simple utilities, then the functions that call those, up to the entry points. You have read everything a function uses by the time you reach it. [Focus mode](#focus-mode) separates the sections by importance instead;
   - moved code called out: when code moved to another file, came with a renamed file, or moved within its file, its summary says where it came from and whether it moved unchanged; when it also changed, the summary names each change, so you can read those and skip the rest. The old and new places are grouped, so you can jump between them. Code that only moved counts as an easy change;
   - per section: the region of code to read, with a summary, a size pill, and a **Stage** button that stages every change inside it. A method whose implementation is longer than 30 lines always gets a section of its own. The pill follows the section name and shows the number of changed lines in the section: green up to 10, amber up to 30, red up to 80, magenta above. A warning icon after the pill marks a section with review findings; hover over it to read them;
   - **Not covered by the review**: changes that no section covers, so nothing slips through. Coverage is checked line by line, also in new files, so the part of a change that a section's range cuts off counts too. Whitespace-only changes, and small changes (up to five lines of code) at most two lines from a section, belong to the nearest section of their file instead: the section shows **+N nearby**, and staging it stages them too. **Stage all** next to the heading stages exactly the listed changes as one undo step. After writing a review, the agent is asked once to cover what it left out (see [Where the context comes from](#where-the-context-comes-from)), so this list is usually empty.
5. In the diff, section summaries appear as collapsible threads above each section, with two buttons in their title: **Elaborate** and **Stage**, always in the same place. A section of removed code only has its comment just above the removed code, with the line before the removal in between. A section that covers a method longer than 60 lines also gets a short **Note** above each distinct part of the method, such as argument checks, the main loop, or cleanup. Notes appear only in the diff, not in the panel. **Elaborate** asks for a more detailed explanation, for example of a long method: Claude continues the review session, rewrites the summary with more detail on what changed and why, sharpens the notes and adds notes where the code is hard to follow. It explains rather than judges, and the result replaces the section's summary and notes. One explanation runs at a time; cancel it from its notification.
6. The agent groups sections that show parts of one entity, such as a method's declaration in a header and its definition in the source file. In a diff, `Ctrl+Alt+O` jumps to the next section of the group, and the summary above a grouped section links its partners. Section cards in the panel link them too.
7. Clicking a section always opens it as a diff. Mostly rewritten code can be easier to read as two complete versions: **Old ↔ New** on a section with an old version opens the HEAD version read-only on the left and the working tree file on the right, both scrolled to the section and without diff markup. **Diff** switches back, and the editor title bar has the same switch. The right side is the real file, so editing and `Ctrl+Alt+S` work there.

The Review view title bar holds **Undo**, **Redo**, the inline ⇄ side-by-side switch, the Claude account, and **Settings**. **Settings** (the gear) opens the [settings screen](#settings-screen).

## Updating the review

**Update review** re-reviews only the code that changed since the review was written. Saving a review keeps a copy of every changed file (`.git/explainyourself/snapshots`), and the update diffs each copy against the current file:

- sections that no edit touches keep their text, and their positions move with the edits;
- sections that an edit touches go to the agent, with the edits and the current diff around them;
- edited code that no section covers, and that differs from HEAD, goes to the agent as new code;
- files that left the change set lose their sections;
- files that joined the change set, changed through a new commit, or have no copy are reviewed again in full;
- a section the agent looked at that no longer covers a change, such as one for code you took out again, is removed.

The copies are of the files as they were when the agent started. You can keep editing while a review or an update is being written: those edits count as made since the review, so the sections move along with them and the next update reviews them.

The extension writes this to `.git/explainyourself/update.md` and resumes the review agent's own session (`claude -p --resume`), so the agent already knows the rest of the change set. The agent returns only the sections and categories that change, by id, and the extension merges them into the review. When the edits touch no reviewed code and add no new code, the update moves the positions without running the agent. If the review session no longer exists, a new agent updates the review from `review.json`. **Full regenerate** reviews the whole change set again.

## Review rules

Besides explaining the changes, the agent reports what a careful reviewer would push back on. Each finding starts with the tag of the rule it breaks. The review rules are what the agent checks while it writes the review: correctness, and what applies to all code.

- **Bug** for code that is wrong and will misbehave, as far as the agent notices it while it explains the code; the thorough search is the correctness pass;
- **Risk** for risky edge cases and changed behavior, after the rest;
- **Hack**, **Duplication** and **Smell**.

Rules for one kind of problem, such as what counts as a bug, architecture, performance, documentation or code style, are not review rules: each kind has a [pass](#passes) of its own, which runs after the review is written.

Each finding has a severity, which colors the warning icon of its section and the bullet of the finding:

| Severity | Color | For |
| --- | --- | --- |
| low | green | documentation, naming, duplication, dead code and other problems of style |
| medium | orange | performance, API and architecture problems, risky edge cases |
| critical | red | an obvious break: a bug, a crash, a race, a leak, lost data, callers that no longer work |

A yellow icon means **Read**: the agent found no problem, but asks you to read the code yourself, because it is hard to get right and costly when wrong, because the rest of the change depends on it, or because the agent could not verify it. The finding says why. It ranks between low and medium.

A finding about one section appears on that section: as the warning icon in the panel, colored by its most severe finding, and under **Check** in its summary in the diff. Findings that span sections appear under the category's **Check**.

The agent also reads the instruction files for coding agents that apply to the changed files: `CLAUDE.md`, `AGENTS.md` and `.claude/CLAUDE.md` in the repository root and in every directory on the way to a changed file. The code style pass holds the changes to the conventions they state, with the tag **Convention**.

The rules are a Markdown file you can edit, in the [settings screen](#settings-screen): the gear, then **Review rules**, or **ExplainYourself: Edit Review Rules**. What you save there is stored in the repository. The agent uses the first of these that exists:

1. `.explainyourself/review-rules.md` in the repository, shared with everyone who works on it;
2. `~/.explainyourself/review-rules.md`, your own rules for all repositories;
3. the built-in defaults.

Write each rule as a bullet that starts with its tag in bold, such as `- **Locking**: …`. A rules file of your own replaces the built-in rules as a whole, so keep the correctness rules in it. A rules file from before the passes existed also holds the rules that are passes now; move those to the passes, or the review and the passes both check for them.

## Focus mode

Reading every changed line does not scale with how much code agents write. **Focus mode**, above the categories, separates the sections of each category by importance: the ones that need you first, under the heading **High importance**, and the rest of the implementation, which the passes (next section) check, under **Regular importance**. You can read only the first and accept the rest with **Stage all** on the category.

It is off for every new review, because with sections sorted by importance, a function can come before the ones it calls. Turning it on applies to the current review and stays through its updates.

A section is of high importance for one of these reasons:

- **API**: the review agent marked it as public API or architecture: declarations in headers and interface files with their documentation, public data layouts and file formats, interfaces exposed to scripts, and the structure of the build. The agent splits sections at the boundary, so a section is either API or implementation: the public part of a class is one section, its private members another.
- **Findings**: a section whose most severe finding is critical or medium (a red or orange warning icon), or that an agent asks you to read yourself (a yellow one).

Both headings show how many of their sections are staged. A category whose sections are all of one kind shows only that heading. The progress grid and **Jump to the next section** follow the order of the panel, in focus mode and without it.

Reviews written before sections were marked count headers and documentation files as API.

## Passes

The agent that writes the review explains the changes and reports what it notices against the review rules on the way. Once the review is shown, the code is checked again in **passes**, each for one kind of problem, while you already read. Findings appear as each pass finishes, marked with the pass they came from, and each pass gets a line under the overview. The line starts with a green check mark when the pass reported nothing, or with the number of its findings on the color of the worst one: yellow, orange for medium and red for critical. Click the line for the verdict of the pass, its time and its cost. The reviewers of a deep check are listed the same way.

One agent runs all passes, one after another in one session. Which agent, depends on who wrote the review:

- **A fork of the coding session wrote it.** That session explains the code best, since it knows why the code is the way it is. But it would be checking its own work, and it carries the whole coding session along with every turn. So a new agent is started for the passes (the agent and model for new reviews, `explainYourself.newAgent`). It reads the review, the diff and the review rules before its first pass.
- **A new agent wrote it** (**New agent** in the session question). It wrote none of the code and has just read it, so it runs the passes itself, as further turns of its session.

Five passes are built in, and run in this order:

- **Correctness**: code that is wrong and will misbehave. The agent goes through the changed code function by function: the edge cases, the callers and overrides of what changed, each failure path to its end, the lock or rule behind each piece of shared state, and what relied on removed code.
- **Architecture and API design**: leaky APIs, classes that do several jobs, dependencies that point the wrong way, features shaped around one caller or bolted on, names and operations that do not pair.
- **Performance**: changes that make code slower or heavier where it runs often: complexity, allocations and copies, blocking work and I/O in loops, wasted work, unbounded growth.
- **Documentation**: documentation and comments that are wrong, missing, noise or hard to read, and documentation that describes the implementation instead of the contract.
- **Code style**: the conventions of the code base: what the project's instructions for coding agents state, and naming, layout and idioms as the surrounding code has them. The built-in text is general; a pass of your own that spells out your conventions finds much more.

A pass works from what the agent has read, and opens more code only where a judgment depends on it: the more calls a pass makes, the more it costs. In a file of high scrutiny it follows the changed code to its callers; in a file of low scrutiny it reports only critical findings (see [areas and scrutiny](#deep-check-reviewer-agents)).

- **Update review** runs no passes of its own. The one update turn, in the session of the review, checks the edited code the way the passes did. It also goes through every open finding, removes those that no longer hold, whichever pass or reviewer reported them, and brings the counts and verdicts in the list of checks up to date.
- **Run passes** under that list runs the enabled passes again over the whole change set, in place of what they found before: for when you changed their instructions or added one. After a review by a fork of the coding session, it starts a new agent again: the last one does not know what changed since.
- `explainYourself.passes` (**Passes** in the [settings screen](#settings-screen)) says whether the passes run as turns of their own. Off, the review checks for the same kinds of problems while it is written, in the one turn it has: cheaper, and less thorough.
- The first pass costs the most. A new agent reads the review and the diff for it. The review's own session has read them, but a pass changes what the session returns, so it reads its context again at full price once. The passes after the first are cheap.

Each pass can be turned off and reworded, and a repository can add passes of its own, in the [settings screen](#settings-screen).

## Deep check: reviewer agents

The deep check is the thorough and expensive way to check the implementation: one new agent per area of the code, each with the instructions of that area's **reviewer**. Every agent reads its files from scratch, which makes it a second pair of eyes that is not anchored on the review, and several times the cost of the review itself. It runs when you start it: **Run deep check** under the list of passes, or **ExplainYourself: Run the Deep Check**. `explainYourself.reviewers` (**Deep check** in the [settings screen](#settings-screen)) can make it follow every new review, or every review and update.

`.explainyourself/reviewers.json` in a repository names the reviewers and assigns folders to them, and says how much each folder matters. The [settings screen](#settings-screen) edits it; this is what it holds:

```json
{
	"reviewers": {
		"gpu-backend": { "name": "GPU backends", "instructions": "reviewers/gpu-backend.md" }
	},
	"areas": [
		{ "paths": ["Source/Core"], "scrutiny": "medium" },
		{ "paths": ["Source/Core/GpuBackend", "Source/Plugins/*GpuBackend"], "scrutiny": "high", "reviewer": "gpu-backend" },
		{ "paths": ["Source/Tests", "**/ThirdParty"], "scrutiny": "low" },
		{ "paths": ["**/Generated"], "reviewer": "none" }
	]
}
```

- **`reviewers`**: an id with a display `name` and its `instructions`, a Markdown file relative to the `.explainyourself` folder: what the area is, where its main types live, the rules every change has to keep, what typically goes wrong, and what to check. An agent definition such as `../.claude/agents/rendering-expert.md` works too; its front matter is left out. A short `prompt` string can stand in for the file. Defining `general` adds instructions to the general reviewer, which takes the files no other reviewer has.
- **`areas`**: `paths` are relative to the repository, with forward slashes. A path matches that file or folder and everything below it; `*` matches inside one path segment, `**` across segments. `scrutiny` is `low`, `medium` (the default) or `high`. `reviewer` is a reviewer id, or `none` for code no reviewer agent should read. Files with `.generated.` in their name never get one. An area can set only one of the two.
- Order matters, as in a `.gitignore` or `CODEOWNERS` file: for each file, the scrutiny and the reviewer each come from the last area that matches the file and sets it. List a folder before its sub-folders, and file name patterns such as `**/CMakeLists.txt` last. Files without a reviewer go to the general one.
- **Scrutiny** decides how deep the passes and the reviewers look. `high`: every changed function and its callers, each changed path followed to its end, and a request to read what could not be verified. `medium`: every changed function. `low`: only critical findings. The review agent sees the scrutiny too.
- **The review and its passes use the reviewers as well**, without running them: they are pointed at the instructions of each area that has changed files, as notes on what matters there.

A submodule can have its own `.explainyourself/reviewers.json`, with paths relative to the submodule; it applies when the submodule is part of the review, and when it is opened on its own. A submodule's own areas come after those of the repository that contains it, as with nested `.gitignore` files: the submodule decides about its files, and the root's areas apply to what it says nothing about. A repository without a config uses `~/.explainyourself/reviewers.json` when that exists.

Each reviewer is launched once per deep check, with all of its files, in the agent and with the model of the review, a few at a time. With the deep check set to follow updates, **Update review** continues each reviewer's session for the files that changed: it checks whether its earlier findings there still hold, and looks at the edits.

## Reviews from a coding session

The session that writes the code can have it reviewed, fix what the review finds, and update the review, all from one request:

> Perform a review, apply meaningful fixes, then update the review. Tell the reviewer that the parser runs on untrusted input.

This takes the `explain-yourself` skill, once per agent: **Install for Claude Code** and **Install for Codex** in the [settings screen](#settings-screen), or **ExplainYourself: Install the explain-yourself Skill**. The extension keeps an installed skill up to date. In Claude Code, `/explain-yourself` starts it too. No server is needed: the skill runs a command line program that comes with the extension.

| Command | |
| --- | --- |
| `review` | Writes a new review. A fork of the session explains the changes and a new agent runs the passes; with `--new-agent`, a new agent does both. |
| `update` | Brings the review up to date after edits. |
| `findings` | Lists the open findings. |

- **In VS Code.** The review is the same one the panel shows, so it appears there, with its progress and a **Cancel** button while it is written. VS Code does not have to be open. Only one review runs at a time, wherever it was started.
- **Message.** `--message "<text>"` or `--message-file <file>` adds to the reviewer's prompt. The reviewer takes it as context: it still reports a problem that the message says is none. In an update, it is where the session says which findings it left and why; the reviewer removes those whose reason holds.
- **Settings.** Agents, models, effort levels and checks are those of the extension. It keeps a copy for the command line in `~/.explainyourself/settings.json`, written when VS Code starts and when a setting changes.
- **Permissions.** Claude Code asks once whether the session may use the skill, and may ask again for `update`, because the skill's permission ends with the turn that loaded it.
- **Submodules.** The session may select the submodules that hold its changes, in the `explainyourself/settings.json` of the git data, because a new worktree starts without a selection. If that worktree is already open in VS Code, reload the window to see the new selection.
- **Cost.** A fork carries the whole session along, so a review from a very long session costs more. `--new-agent` avoids that.
- **Codex** runs commands in a sandbox without network, so the skill has it ask to run these outside the sandbox.
- **Perforce.** The commands take `--p4-change <number>`, and `review` also `--p4-base shelf|depot`.

## Settings screen

The gear in the title bar of the Review view, or **ExplainYourself: Settings**, opens a screen with two kinds of settings. **General** and **Display and behavior** are your own and apply to all repositories; they are VS Code settings, and work without an open repository.

- **General** holds the agents and when the checks run.
  - *Claude Code* and *Codex*: the model and the effort level of each. The model lists come from the CLIs. For Claude, a newer Claude Code that the desktop app or the VS Code extension brought along is asked too, because an older CLI runs new models but does not list them. **Other…** takes the id of any other model.
  - *New agents*: the agent that starts when a review continues no session, and an effort level of its own. It applies to new reviews and their updates, separate passes and the deep check.
  - *Passes* and *Deep check*: whether and when each runs by itself.
- **Display and behavior** holds the on/off settings of diffs and staging, such as VS Code's changed-line and changed-word colors, the summaries in diffs, section highlights, **Plain Old ↔ New**, jumping to the next section after staging, and asking which session to fork. A link opens the remaining settings, such as paths and the diff algorithm.

The other pages steer the reviews of the open repository. What you save there goes to its `.explainyourself` folder, so that it can be committed and shared; each page names its file and can open it in an editor.

| Page | What it edits | Stored in |
| --- | --- | --- |
| **Review rules** | The [rules](#review-rules) the review checks the changes against: correctness, and what applies to all code. | `review-rules.md` |
| **Passes** | The instructions of each pass, and whether it runs: the place for rules about one kind of problem. **+ Add pass** adds one of your own, such as a security pass. | `passes/<id>.md`, and `passes` in `reviewers.json` |
| **Deep check** | The reviewers with their instructions, and the areas with their scrutiny. With submodules under review, each repository has its own. | `reviewers/<id>.md` and `reviewers.json` |

- A page that shows built-in text stores nothing until you change it, and **Use built-in text** removes your version again, so that the built-in text follows later versions of the extension.
- The rules and the passes of a review come from the repository that is open. A submodule's own apply when it is opened on its own.
- The rest of the prompt (who the review is written for, what categories and sections hold, the reading order, how findings are written) is not a project's to edit. It is in the `prompts` folder of the extension, one Markdown file per part; **Show last prompt** shows the whole prompt as it was sent.

## Committing

**Commit…** in the panel, or the commit button in the title bar of **Changes**, opens the commit window. It commits what is staged, in the repository and in every submodule that has staged changes, with one message.

- **Message.** The review agent writes it: the review session continues, so it knows what the change does, and reads your recent commit messages for the style, such as the category word a first line starts with and whether further lines follow as a list. Without a review, a new agent reads the staged changes. You can type or edit the message while the agent works; a suggestion never overwrites what you typed, and **Write a new suggestion** asks again.
- **Reviewed by you.** How much of the change you read: **Full**, **Partial**, **Architecture** (only the API and architecture) or **None**. You choose it for every commit: nothing is preselected, and **Commit** stays disabled until you do. The choice goes to the end of the first line as `[review: full]`, `[review: partial]`, `[review: arch]` or `[review: none]`. The window shows the first line as it will be committed.
- **What the commit takes.** Per repository: the staged files, and the submodules whose commit it records. A repository above a submodule that gets a commit records the submodule's new commit, whether you staged that or not, and so does one whose submodule moved to another commit earlier. Submodules are committed first, then the repositories that hold them.
- **What stays behind.** Files with unstaged changes are listed per repository in a warning box, with **Stage all**, and counted next to the Commit button, so that none is left out by accident. Untracked files count.

If a commit fails in one repository, for example in a hook, the repositories above it are not committed, and the window says which ones were. After a commit that leaves no changes, the review is put aside (`.git/explainyourself/review.committed.json`) and the panel is ready for the next change set. Perforce changelists are submitted with p4, not from here.


## Review history

A repository holds one review at a time: an update takes out the findings that no longer hold, and a new review or a commit ends it. What happened to each review is kept in `~/.explainyourself/history`, for all repositories, so it is still there after a worktree is removed. Every review has one JSON file, named by its date and id, and each run of the reviewer adds to it:

- the repository, working tree and branch or changelist, the coding session that wrote the changes with its agent and model, and the title and files of the change set;
- each run: when, by which model, the message the session passed on, and the verdicts of the checks after it;
- each finding: its rule tag, severity, text, place and code when it was found, what it said before an update reworded it, and its `status`.

| Status | |
| --- | --- |
| `open` | In the review when it was last seen. |
| `fixed` | It was a problem, and the edits solved it. `reason` says how. |
| `rejected` | It was no problem, or was left on purpose. `reason` says why. |
| `obsolete` | Its code is gone, for another reason. |
| `committed` | Its code was committed with the finding open. |
| `replaced` | A new review took the place of the one it was in. |
| `dropped` | It left the review without a word from the agent, such as when a pass ran again and did not report it again. |

The agent that updates the review decides between the first outcomes, so they are its judgment. A review that was committed outside the commit window is closed when the next review of that working tree is written; until then, and when the worktree is removed or a changelist is submitted, its findings stay `open`. A review from before the history existed joins it with its next update, or when it is replaced or committed.

The files hold code of your repositories and never leave your computer. Nothing removes them; delete the ones you do not want to keep.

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

## Perforce changelists

**ExplainYourself: Open Perforce Changelist…** (also **Change…** in the Review panel, and a button in the **Changes** view title bar) lists the pending changelists of the client workspace that the open folder belongs to. Pick one, or enter a number or `default`. The extension finds the client the way `p4` does (P4CONFIG, P4CLIENT, `p4 set`); `explainYourself.p4Client` overrides it. The changelist reopens with the window.

The review works as for git, with one difference: Perforce has no staging, so marking a change as **reviewed** takes its place. The **Stage** buttons, CodeLenses and `Ctrl+Alt+S` mark hunks, lines, sections and categories as reviewed, and undo works the same way. **Changes** lists the files as **Not reviewed** and **Reviewed**.

How it works: each changelist has a hidden git repository in `~/.explainyourself/p4/<client>/<changelist>`. Its work tree is the client root, so you edit the real workspace files, and nothing is copied into the workspace. Its HEAD holds the revision each text file was opened at (fetched with `p4 print`), and its index holds what you marked as reviewed. Git only looks at the files of the changelist: the repository lists no untracked files, and nothing else finds it, since the workspace has no `.git` folder. Line ending conversion is off, so the diff compares the bytes `p4` writes.

The extension checks the changelist every 30 seconds (`explainYourself.p4RefreshSeconds`), when the window gets focus, on **Refresh**, and before a review is generated:

- files opened in the changelist join the review; reverted or reopened files leave it;
- after a sync and resolve, a file is compared with its new base revision, and what you marked as reviewed carries over where it merges cleanly; otherwise the file has to be reviewed again, and a warning says so. While a resolve is pending, the file keeps its old base;
- binary files are listed in the panel but not reviewed;
- without a connection, for example with the VPN down, the review keeps working with the last state.

### Shelved changelists

When a changelist has shelved files, every new review (**Generate review**, **Full regenerate**, or an update that has to start over) asks what to compare the workspace with:

- **Shelved files**: only what changed since the files were shelved, which is what reviewers of the shelf have not seen yet. A file opened after shelving is compared with the revision it was opened at, so all of its changes count. A file deleted in the shelf and still deleted shows nothing.
- **Depot revisions**: the whole changelist, as described above.

**Update review** keeps the base of the review it updates. With the shelf as base, shelving again moves the base to the new shelf (the extension notices the changed content), and what you marked as reviewed carries over where it merges cleanly. The panel shows the base under the changelist description, and the diff tab of a shelved file names its old side **Shelf**.

Switching the base starts the review marks over for every file whose base changes. Two cases get a warning: a file synced to another revision since it was shelved, whose diff then also contains the changes between the two revisions; and a file that is shelved but no longer open, whose revert the review cannot show. The prompt tells Claude about both, and that the shelved version is what reviewers already saw.

The review agent may run read-only `p4` commands (`describe`, `filelog`, `annotate`, `print`, `diff` and others) instead of git commands, with `P4CLIENT` set to the client. The prompt names the changelist and includes its description. Sessions that ran `p4` commands with the changelist number, such as the session that created it, rank first among sessions that wrote as many of its lines.

Picking a changelist removes the data of changelists that are no longer pending, such as submitted ones. `/explain-yourself` works for changelists too: the skill passes `--p4-change <number>`, and for a changelist with shelved files, the session asks you which base to use and passes `--p4-base shelf` or `--p4-base depot`. Needs git 2.25 or later.

## Where the context comes from

The review is written for a reviewer who has never seen the code. The agent gets the most context from the session that wrote the code. **Generate review** searches recent Claude Code transcripts (`~/.claude/projects`, or the projects of the repository's profile, see below) and Codex transcripts (see [Codex](#codex)) for the sessions that wrote the uncommitted code, and asks which one to fork (`claude -p --resume <id> --fork-session`), so the reviewer agent inherits the whole conversation. The original session is not modified. A session ranks by how many of the added lines it wrote, not by how often it touched the files, so a session whose edits are long committed ranks last. Edits of the session's subagents count too, and so do lines it wrote outside the repository, such as a draft copied in later, a script that generates the code, or an edit made by a shell command, where the code is a line or a string literal of the command. The list ends with **New agent**: it starts without a session, receives the matching transcripts, and greps them for intent and requirements. Turn off `explainYourself.askForSession` to skip the question: the best match is forked when it wrote any of the lines, otherwise a new agent starts.

The search reads every transcript of the last `explainYourself.sessionSearchDays` days, which takes seconds per gigabyte. So it keeps what it read from each transcript in `~/.explainyourself/cache/sessions`: where the session ran, its title, the files it edited and hashes of the lines it wrote, not the code. A later search reads only the transcripts that changed since, and the extension reads ahead when the Review panel first shows, so **Generate review** asks its question at once. Entries unused for 30 days are removed; the folder can be deleted at any time.

Sections are kept short enough to read without scrolling: the agent is asked for at most 50 lines per section, counting removed lines shown between them. It splits a long function into parts, and gives changes that are far apart sections of their own instead of one section stretched over the unchanged code between them. Sections of removed code only, and code that cannot be split, such as one long table, may be longer.

After the agent returns the review, the extension checks that its sections cover every changed line and that none is longer than 60 lines. If not, the review is shown right away, and the same agent session continues in the background with only those problems (`repair.md`, next to the review): it splits the long sections, and extends a neighbouring section or adds new ones for the uncovered lines; the changes then appear in the panel. A one-line bar above the review shows the pass; expand it for the log, or cancel it to keep the review as it is. This happens once; anything still uncovered is listed under **Not covered by the review**.

With several Claude Code profiles, such as a work account in `~/.claude-work`, a repository names its profile in `.claude/profile`: a file containing `work` selects `~/.claude-work`, and in general `<name>` selects `~/.claude-<name>`. Without the file, or when that folder does not exist, the default profile is used (`CLAUDE_CONFIG_DIR`, or `~/.claude`). The extension then searches that profile's transcripts, runs every review agent in it (so a forked session continues under the same account), shows its account and profile name in the status bar and the Review panel, and installs `/explain-yourself` there.

Claude review agents use Opus 5.6 (`claude-opus-5-6`) unless `explainYourself.model` says otherwise, and Codex agents Astra 6.3 (`gpt-6.3-astra`) unless `explainYourself.codexModel` does; choose both, and the effort levels, in the [settings screen](#settings-screen). Below the buttons, the panel shows the chosen models. With the review, it shows the agent and model that wrote it, and the cost. Runs that resume or fork a session report the session's whole cost, so for those the extension estimates the run's share from its token counts and shows it with ≈.

Agents run read-only: `Read`, `Grep`, `Glob`, and read-only git commands (Codex agents: its read-only sandbox). The review is stored in `.git/explainyourself/review.json`, next to the annotated diff the agent reads (`changes.txt`) and the last prompt sent to the agent (`prompt.md`; open it with the **Prompt** link in the panel or **ExplainYourself: Show Last Prompt Sent to the Agent**).

## Codex

Reviews run in Claude Code or Codex, and each has its own model: `explainYourself.model` for Claude, `explainYourself.codexModel` for Codex (empty: the model of your Codex config). Pick both in the [settings screen](#settings-screen); the Codex list is the catalog of Codex's own model picker. The session decides the agent, so working in both needs no switching:

- **Sessions.** The session search covers Codex sessions too (`~/.codex/sessions`, or `$CODEX_HOME/sessions`), ranked together with the Claude Code sessions by the uncommitted lines they wrote. Each session is forked by its own agent with that agent's model: a Codex session with `codex exec fork`, a Claude Code session with `claude --resume --fork-session`. A session that cannot be forked, because its CLI is missing or the folder it ran in is gone, is read by a new agent instead.
- **New agents.** The session list offers a new Claude Code agent and a new Codex agent. `explainYourself.newAgent` (**New agents** in the settings screen) picks the agent when nothing asks: **Generate Fresh Review**, and generation without the question when no session wrote the changes.
- **Updates.** **Update review**, **Elaborate** and the follow-up pass continue the review's own session in its agent (`codex exec resume` for Codex). If that agent's CLI is gone, the other agent updates the review from the review file.
- **Read-only.** Codex has no list of allowed tools, so the agent runs in Codex's read-only sandbox (`sandbox_mode=read-only`, no approval prompts), with your MCP servers and the features that reach outside the repository (apps, plugins, browsers, image generation, memories) turned off for the run.
- **CLI.** The extension uses the newest Codex CLI it finds: `codex` on PATH, or the one inside the Codex app. Forking needs a recent CLI; the Codex app's is recent, an old npm install may not be. Set `explainYourself.codexPath` to pick one.
- **Cost.** Codex reports no cost, so the panel shows none for Codex runs.
- **Perforce.** In the read-only sandbox, `p4` may not see the settings stored with `p4 set`, so the agent may not be able to run p4 commands; the annotated diff still holds every change.

Review sessions show up in Codex's session list, like Claude Code review sessions do in Claude Code's, and the session search leaves them out.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `explainYourself.model` | `claude-opus-5-6` | Claude model for reviews that run in Claude Code, e.g. `claude-sonnet-5-6`. Empty: the Claude Code default. |
| `explainYourself.effort` | (Claude Code settings) | Effort level of everything the extension runs in Claude Code: `low`, `medium`, `high`, `xhigh` or `max`. Empty: the effort of your Claude Code settings. |
| `explainYourself.codexModel` | `gpt-6.3-astra` | Codex model for reviews that run in Codex, e.g. `gpt-6-luna`. Empty: the model of your Codex config. |
| `explainYourself.codexEffort` | (Codex config) | Effort level of everything the extension runs in Codex; the levels depend on the model. |
| `explainYourself.newAgent` | `claude` | Agent for reviews that continue no session: `claude` or `codex`. |
| `explainYourself.newAgentEffort` | (as the agent) | Effort level of agents started without a coding session, for the agent of `newAgent`. |
| `explainYourself.passes` | on | After a new review, check the code again in [passes](#passes). Off: the review checks for the same in its one turn. |
| `explainYourself.reviewers` | `off` | When the [deep check](#deep-check-reviewer-agents) runs by itself: `off` (only when you start it), `newReviews` or `always` (after reviews and updates). |
| `explainYourself.claudePath` | (auto) | Path to `claude`. |
| `explainYourself.codexPath` | (auto) | Path to `codex`. Empty: the newest of `codex` on PATH and the Codex app's. |
| `explainYourself.p4Path`, `p4Client` | (auto) | Path to `p4`, and the Perforce client workspace when p4's own settings should not decide. |
| `explainYourself.p4RefreshSeconds` | 30 | How often an open changelist is checked for files that joined or left it. |
| `explainYourself.sessionSearchDays` | 14 | How far back to search session transcripts. |
| `explainYourself.askForSession` | on | Before generating a review, choose the session to fork, or a new Claude Code or Codex agent. |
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
node scripts/e2e-long.js gpt-6-luna  # the same with a Codex model, in Codex (CODEX_PATH picks the CLI)
node scripts/e2e-reviewers.js sonnet  # a review with its passes ("deep" as second argument: with reviewer agents), an update, and a commit with a suggested message
```

`src/core` has no VS Code dependency: git access, diff parsing, staging, the session finder, the prompt, and the agent runner. `src/ui` holds the VS Code integration. `prompts` holds the prose of the prompts as Markdown: the parts of the review prompt, the built-in review rules (`rules.md`) and the built-in passes (`passes/`).

## Publishing

1. Create a publisher at https://marketplace.visualstudio.com/manage and put its ID in `publisher` in `package.json`.
2. Create an Azure DevOps personal access token with the **Marketplace (Manage)** scope, for all accessible organizations.
3. Run `npx vsce login <publisher>` and paste the token.
4. Run `npm run publish`. Later releases: `npm run publish -- patch` (or `minor`, `major`) raises the version and publishes.

For VSCodium, Cursor and other editors that use Open VSX: create an account and token at https://open-vsx.org, then run `npx ovsx publish explain-yourself-<version>.vsix -p <token>`.
