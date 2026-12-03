import { spawn } from 'child_process';

/** Error raised when a p4 command fails or reports an error. */
export class P4Error extends Error {
	constructor(message: string, public readonly args: string[]) {
		super(message);
	}
}

export interface P4Connection {
	/** Directory p4 runs in, so that P4CONFIG files there apply. */
	cwd: string;
	/** Client workspace. Unset: p4's own settings decide. */
	client?: string;
}

/** Runs p4 with the given arguments and returns stdout. */
export type P4Runner = (conn: P4Connection, args: string[], input?: string) => Promise<Buffer>;

let p4Path = 'p4';

export function setP4Path(path: string): void {
	p4Path = path || 'p4';
}

const LOGIN_ERROR = /P4PASSWD|session has expired|please login|Perforce password/i;

function failure(stderr: string, args: string[]): P4Error {
	const text = stderr.trim();
	if (LOGIN_ERROR.test(text)) {
		return new P4Error('The Perforce login expired. Run "p4 login" and try again.', args);
	}
	return new P4Error(`p4 ${args.join(' ')} failed: ${text}`, args);
}

/** Spawns the p4 executable. */
export const runP4: P4Runner = (conn, args, input) =>
	new Promise((resolve, reject) => {
		const full = [...(conn.client ? ['-c', conn.client] : []), ...args];
		const child = spawn(p4Path, full, { cwd: conn.cwd, windowsHide: true, env: { ...process.env, PWD: conn.cwd } });
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout.on('data', (d: Buffer) => out.push(d));
		child.stderr.on('data', (d: Buffer) => err.push(d));
		child.on('error', (e) => reject(new P4Error(`Could not run p4 (${e.message}). Set explainYourself.p4Path.`, full)));
		child.on('close', (code) => {
			const stderr = Buffer.concat(err).toString('utf8');
			if (code !== 0) {
				reject(failure(stderr || Buffer.concat(out).toString('utf8'), full));
				return;
			}
			resolve(Buffer.concat(out));
		});
		child.stdin.end(input ?? '');
	});

export type P4Record = Record<string, string>;

/**
 * Runs a command with tagged JSON output (`-Mj -ztag`), one record per line. p4 reports messages as records
 * with a severity and still exits with 0: warnings (2), such as "no such file(s)", yield no record, and
 * errors (3 and up) throw.
 */
export async function p4Json(run: P4Runner, conn: P4Connection, args: string[], input?: string): Promise<P4Record[]> {
	const out = await run(conn, ['-Mj', '-ztag', ...args], input);
	const records: P4Record[] = [];
	for (const line of out.toString('utf8').split(/\r?\n/)) {
		if (!line.trim()) {
			continue;
		}
		let record: Record<string, unknown>;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if ('severity' in record && 'generic' in record && 'data' in record) {
			if (Number(record.severity) >= 3) {
				throw failure(String(record.data), args);
			}
			continue;
		}
		records.push(Object.fromEntries(Object.entries(record).map(([k, v]) => [k, String(v)])));
	}
	return records;
}

export interface P4ClientInfo {
	client: string;
	/** Local root directory of the client workspace. */
	root: string;
}

export async function clientInfo(run: P4Runner, conn: P4Connection): Promise<P4ClientInfo> {
	const [info] = await p4Json(run, conn, ['info']);
	const client = info?.clientName;
	if (!client || client === '*unknown*') {
		throw new P4Error(`No Perforce client workspace is set for ${conn.cwd}. Set P4CLIENT, a P4CONFIG file, or explainYourself.p4Client.`, ['info']);
	}
	const root = info.clientRoot;
	if (!root || root === 'null') {
		throw new P4Error(`The Perforce client ${client} has no root directory; clients without one are not supported.`, ['info']);
	}
	return { client, root };
}

export interface PendingChange {
	change: string;
	description: string;
}

/** Pending changelists of a client, newest first. */
export async function pendingChanges(run: P4Runner, conn: P4Connection, client: string): Promise<PendingChange[]> {
	const records = await p4Json(run, conn, ['changes', '-s', 'pending', '-c', client, '-l', '-m', '100']);
	return records.map((r) => ({ change: r.change, description: (r.desc ?? '').trim() }));
}

/** Description of a changelist; empty for the default changelist. */
export async function changeDescription(run: P4Runner, conn: P4Connection, change: string): Promise<string> {
	if (change === 'default') {
		return '';
	}
	const [record] = await p4Json(run, conn, ['change', '-o', change]);
	return (record?.Description ?? '').trim();
}

/** A file open in a changelist of the client. */
export interface OpenedFile {
	depotFile: string;
	/** Local path. */
	clientFile: string;
	action: string;
	/** File type it is open as, such as "text" or "binary+l". */
	type: string;
	/** Revision it was opened at; empty for adds and branches. */
	workRev: string;
	haveRev: string;
	/** Set while a resolve is pending after a sync. */
	unresolved: boolean;
}

/** Files open in a changelist of the client. `change` is a number or "default". */
export async function openedFiles(run: P4Runner, conn: P4Connection, client: string, change: string): Promise<OpenedFile[]> {
	const fields = 'depotFile,clientFile,action,type,headType,workRev,haveRev,unresolved,change';
	const records = await p4Json(run, conn, ['fstat', '-Ro', '-e', change, '-T', fields, `//${client}/...`]);
	return records
		.filter((r) => r.depotFile && r.clientFile && (!r.change || r.change === change))
		.map((r) => ({
			depotFile: r.depotFile,
			clientFile: r.clientFile,
			action: r.action ?? '',
			type: r.type ?? r.headType ?? 'text',
			workRev: r.workRev ?? '',
			haveRev: r.haveRev ?? '',
			unresolved: r.unresolved !== undefined
		}));
}

/** A file shelved in a pending changelist. */
export interface ShelvedFile {
	depotFile: string;
	action: string;
	type: string;
	/** Revision the shelved file is based on; empty for adds. */
	rev: string;
	/** MD5 of the shelved content; changes when the file is shelved again with other content. */
	digest: string;
	fileSize: string;
}

/** Files shelved in a pending changelist; none for the default changelist, which cannot be shelved. */
export async function shelvedFiles(run: P4Runner, conn: P4Connection, change: string): Promise<ShelvedFile[]> {
	if (change === 'default') {
		return [];
	}
	const [record] = await p4Json(run, conn, ['describe', '-S', '-s', change]);
	const files: ShelvedFile[] = [];
	for (let i = 0; record?.[`depotFile${i}`]; i++) {
		files.push({
			depotFile: record[`depotFile${i}`],
			action: record[`action${i}`] ?? '',
			type: record[`type${i}`] ?? 'text',
			rev: record[`rev${i}`] ?? '',
			digest: record[`digest${i}`] ?? '',
			fileSize: record[`fileSize${i}`] ?? ''
		});
	}
	return files;
}

/**
 * Writes a depot revision, or a shelved file (`<depot path>@=<change>`), to a local file as the client would sync
 * it: line endings, character set and expanded keywords match the workspace file.
 */
export async function printToFile(run: P4Runner, conn: P4Connection, spec: string, outFile: string): Promise<void> {
	await run(conn, ['print', '-q', '-o', outFile, spec]);
}

/** Whether a Perforce file type holds text, which the review can diff. */
export function isTextType(type: string): boolean {
	return /^(?:[a-z]*text|unicode|utf8|utf16)/.test(type);
}
