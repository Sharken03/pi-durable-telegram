import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { processStartTime } from "./proc-start.ts";

export type LockOwner = {
	pid: number;
	startTime?: string;
	host: string;
	startedAt: string;
	/** The owner also holds the kernel lock, so on its own host a free kernel lock means that it is gone. */
	kernel?: true;
};

export class LockHeld extends Error {
	readonly owner: LockOwner | undefined;
	constructor(owner: LockOwner | undefined, reason: string) {
		super(reason);
		this.name = "LockHeld";
		this.owner = owner;
	}
}

export interface DataDirLock {
	readonly path: string;
	release(): void;
}

export type LockProbe = {
	readonly pid: number;
	readonly host: string;
	/** `process.kill(pid, 0)`: throws ESRCH for a dead pid, EPERM for a pid of another user. */
	readonly signal: (pid: number) => void;
	readonly startTime: (pid: number) => string | undefined;
	readonly now: () => number;
};

const defaultProbe = (): LockProbe => ({
	pid: process.pid,
	host: hostname(),
	signal: (pid) => process.kill(pid, 0),
	startTime: processStartTime,
	now: Date.now,
});

const GARBAGE_GRACE_MS = 10_000;
const SQLITE_BUSY = 5;

/** Open kernel locks. A collected `DatabaseSync` closes its file, which would free the lock of a running owner. */
const held = new Set<DatabaseSync>();

/**
 * Take the single-owner lock of a data directory. The lock is an exclusive SQLite transaction on `owner.lock.db`: a
 * file lock that the kernel frees when the process ends, also after SIGKILL or a power cut. Never open or copy that
 * file in this process with `node:fs`: closing it would free the lock. Never delete it: a new file is a new lock.
 *
 * `owner.lock` says who the owner is. It also keeps out owners that the kernel lock cannot show: another host on a
 * shared file system, and a version that has only this file. Refusal is `LockHeld`.
 */
export function acquireDataDirLock(dir: string, probe: LockProbe = defaultProbe()): DataDirLock {
	const path = join(dir, "owner.lock");
	const kernel = takeKernelLock(`${path}.db`);
	if (kernel === undefined) throw heldBy(readOwner(path));
	try {
		writeOwner(path, probe);
	} catch (error) {
		freeKernelLock(kernel);
		throw error;
	}
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		releaseIfOurs(path, probe);
		freeKernelLock(kernel);
	};
	return { path, release };
}

/** The connection that holds the lock, or undefined when another connection has it. */
function takeKernelLock(path: string): DatabaseSync | undefined {
	const db = new DatabaseSync(path);
	try {
		db.exec("BEGIN EXCLUSIVE");
	} catch (error) {
		db.close();
		if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return undefined;
		throw error;
	}
	held.add(db);
	return db;
}

function freeKernelLock(db: DatabaseSync): void {
	held.delete(db);
	db.close();
}

function heldBy(owner: LockOwner | undefined): LockHeld {
	const who = owner === undefined ? "another process" : `pid ${owner.pid} (since ${owner.startedAt})`;
	return new LockHeld(owner, `DATA_DIR is used by ${who}`);
}

/**
 * Under the kernel lock: write the owner record. An existing one is replaced only under `owner.lock.takeover`, created
 * exclusively. That marker serializes the owners that the kernel lock cannot: other hosts and older versions, which use
 * the same marker.
 */
function writeOwner(path: string, probe: LockProbe): void {
	const owner: LockOwner = {
		pid: probe.pid,
		host: probe.host,
		startedAt: new Date(probe.now()).toISOString(),
		kernel: true,
		...optionalStart(probe.startTime(probe.pid)),
	};
	if (tryCreate(path, owner)) return;
	const marker = `${path}.takeover`;
	if (!tryCreate(marker, owner)) replaceStale(marker, owner, probe);
	try {
		replaceStale(path, owner, probe);
	} finally {
		releaseIfOurs(marker, probe);
	}
}

function replaceStale(path: string, owner: LockOwner, probe: LockProbe): void {
	const reason = takeoverRefusal(path, probe);
	if (reason !== undefined) throw new LockHeld(readOwner(path), reason);
	unlinkQuiet(path);
	if (!tryCreate(path, owner)) throw new LockHeld(readOwner(path), "another process took the lock first");
}

function optionalStart(startTime: string | undefined): { startTime?: string } {
	return startTime === undefined ? {} : { startTime };
}

function tryCreate(path: string, owner: LockOwner): boolean {
	let fd: number;
	try {
		fd = openSync(path, "wx", 0o600);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
	try {
		writeSync(fd, `${JSON.stringify(owner)}\n`);
	} finally {
		closeSync(fd);
	}
	return true;
}

function readOwner(path: string): LockOwner | undefined {
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as Partial<LockOwner>;
		return typeof value.pid === "number" && typeof value.host === "string" ? (value as LockOwner) : undefined;
	} catch {
		return undefined;
	}
}

/** Under the kernel lock: why the existing record must be respected, or undefined when it is stale. */
function takeoverRefusal(path: string, probe: LockProbe): string | undefined {
	const owner = readOwner(path);
	if (owner === undefined) return garbageRefusal(path, probe);
	if (owner.host !== probe.host) return `DATA_DIR is locked by pid ${owner.pid} on host ${owner.host}`;
	if (owner.kernel === true) return undefined;
	// Written by a version without the kernel lock: only its pid tells whether it still runs.
	const alive = isAlive(owner.pid, probe);
	if (alive === "dead" || pidReused(owner, probe)) return undefined;
	if (alive === "other_user") return `DATA_DIR is used by pid ${owner.pid} of another user (since ${owner.startedAt})`;
	return `DATA_DIR is used by pid ${owner.pid} (since ${owner.startedAt})`;
}

/** The pid now belongs to a process with another start time (Linux `/proc/<pid>/stat` is readable for any user). */
function pidReused(owner: LockOwner, probe: LockProbe): boolean {
	if (owner.startTime === undefined) return false;
	const current = probe.startTime(owner.pid);
	return current !== undefined && current !== owner.startTime;
}

function garbageRefusal(path: string, probe: LockProbe): string | undefined {
	const age = ageMs(path, probe);
	// Gone since `tryCreate` found it: another host or an older version is at work here, and its next record is not stale.
	if (age === Number.POSITIVE_INFINITY) return "another process changed the DATA_DIR lock file";
	return age > GARBAGE_GRACE_MS ? undefined : "DATA_DIR lock file is being written by another process";
}

/** Age of a file by mtime; infinite when it is gone. */
function ageMs(path: string, probe: LockProbe): number {
	try {
		return probe.now() - statSync(path).mtimeMs;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}

function isAlive(pid: number, probe: LockProbe): "alive" | "dead" | "other_user" {
	try {
		probe.signal(pid);
		return "alive";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "EPERM" ? "other_user" : "dead";
	}
}

function unlinkQuiet(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// Already gone.
	}
}

function releaseIfOurs(path: string, probe: LockProbe): void {
	const owner = readOwner(path);
	if (owner?.pid === probe.pid && owner.host === probe.host) unlinkQuiet(path);
}
