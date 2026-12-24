import { existsSync, promises as fs, readFileSync, rmSync, writeFileSync } from 'fs';
import * as path from 'path';
import { AgentProgress } from './agent';
import { reviewDir } from './review';

/**
 * A review in progress, as `run.json` next to the review tells it. The extension and the command line both write
 * it, so that only one of them works on a review at a time and the panel shows the progress of either.
 */
export interface RunInfo {
	pid: number;
	/** Last sign of life, as a time in milliseconds. */
	at: number;
	/** Whether a finished review is on screen already while the work goes on. */
	followUp: boolean;
	log: AgentProgress[];
}

export const RUN_FILE = 'run.json';
const CANCEL_FILE = 'run.cancel';
/** A run that gave no sign of life for this long is over, even when another program now has its process id. */
const STALE_MS = 60000;

const runFile = (gitDir: string) => path.join(reviewDir(gitDir), RUN_FILE);
const cancelFile = (gitDir: string) => path.join(reviewDir(gitDir), CANCEL_FILE);

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		// No permission to signal it: it exists.
		return (e as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/** The run in progress over the review in `gitDir`, if any. */
export function currentRun(gitDir: string): RunInfo | undefined {
	try {
		const info = JSON.parse(readFileSync(runFile(gitDir), 'utf8')) as RunInfo;
		return Date.now() - info.at < STALE_MS && alive(info.pid) ? info : undefined;
	} catch {
		return undefined;
	}
}

/** Asks the process that runs the review to stop. */
export function requestCancel(gitDir: string): void {
	writeFileSync(cancelFile(gitDir), '');
}

export interface Run {
	progress: (p: AgentProgress) => void;
	/** From now on the panel shows the review next to the progress. */
	showReview: () => void;
	end: () => void;
}

/** Announces a run. Throws when one is in progress. `onCancel` is called when someone asks for its end. */
export async function beginRun(gitDir: string, onCancel: () => void): Promise<Run> {
	await fs.mkdir(reviewDir(gitDir), { recursive: true });
	const file = runFile(gitDir);
	const info: RunInfo = { pid: process.pid, at: Date.now(), followUp: false, log: [] };
	if (currentRun(gitDir)) {
		throw new Error('A review of these changes is being written already. Wait for it to finish, or cancel it in the review panel.');
	}
	rmSync(file, { force: true });
	rmSync(cancelFile(gitDir), { force: true });
	try {
		writeFileSync(file, JSON.stringify(info), { flag: 'wx' });
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
			throw new Error('A review of these changes was just started. Wait for it to finish.');
		}
		throw e;
	}

	let dirty = false;
	const write = () => {
		dirty = false;
		info.at = Date.now();
		try {
			writeFileSync(file, JSON.stringify(info));
		} catch {
			// The progress is for display only; the next write may work.
		}
	};
	let ticks = 0;
	const timer = setInterval(() => {
		if (existsSync(cancelFile(gitDir))) {
			rmSync(cancelFile(gitDir), { force: true });
			onCancel();
		}
		if (dirty || ++ticks % 15 === 0) {
			write();
		}
	}, 1000);
	timer.unref();
	return {
		progress: (p) => {
			info.log = [...info.log, p].slice(-40);
			dirty = true;
		},
		showReview: () => {
			info.followUp = true;
			dirty = true;
		},
		end: () => {
			clearInterval(timer);
			rmSync(file, { force: true });
			rmSync(cancelFile(gitDir), { force: true });
		}
	};
}
