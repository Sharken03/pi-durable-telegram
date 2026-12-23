import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { acquireDataDirLock, LockHeld, type LockProbe } from "../../src/runtime/lock.ts";
import { tempDir } from "../helpers/agent.ts";

const LOCK_MODULE = new URL("../../src/runtime/lock.ts", import.meta.url).href;

function probe(over: Partial<LockProbe> = {}): LockProbe {
	return { pid: 100, host: "h1", signal: () => undefined, startTime: () => "s100", now: Date.now, ...over };
}

const dead = () => {
	throw Object.assign(new Error("no such process"), { code: "ESRCH" });
};
const otherUser = () => {
	throw Object.assign(new Error("not permitted"), { code: "EPERM" });
};

const ownerPid = (dir: string) => JSON.parse(readFileSync(join(dir, "owner.lock"), "utf8")).pid as number;

/** The record that a version without the kernel lock leaves behind. */
function oldRecord(dir: string, over: Record<string, unknown> = {}): void {
	const record = { pid: 1, host: "h1", startedAt: "2026-01-01T00:00:00.000Z", startTime: "s1", ...over };
	writeFileSync(join(dir, "owner.lock"), `${JSON.stringify(record)}\n`);
}

async function inDir(work: (dir: string) => void | Promise<void>): Promise<void> {
	const { dir, cleanup } = await tempDir();
	try {
		await work(dir);
	} finally {
		await cleanup();
	}
}

/** A process that waits until `startAt`, tries to take the lock, prints the result and stays alive. */
function contender(dir: string, startAt = 0) {
	const code = `
		const { acquireDataDirLock } = await import(${JSON.stringify(LOCK_MODULE)});
		while (Date.now() < ${startAt});
		try { acquireDataDirLock(${JSON.stringify(dir)}); console.log("owner"); } catch (error) { console.log(error.name); }
		setInterval(() => {}, 1000);`;
	const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	const result = new Promise<string>((resolve) => {
		child.stdout.once("data", (data) => resolve(String(data).trim()));
		child.once("exit", () => resolve("exited"));
	});
	const kill = async () => {
		child.kill("SIGKILL");
		await exited;
	};
	return { pid: child.pid, result, kill };
}

test("lock: create, refuse a second owner, release only once", () =>
	inDir((dir) => {
		const lock = acquireDataDirLock(dir, probe());
		assert.equal(ownerPid(dir), 100);
		// The pid looks dead, but the kernel lock is held: no guess about the pid can take it over.
		assert.throws(
			() => acquireDataDirLock(dir, probe({ pid: 200, signal: dead, startTime: () => "s200" })),
			(error: unknown) => {
				assert.ok(error instanceof LockHeld);
				assert.equal(error.owner?.pid, 100);
				assert.match(error.message, /pid 100/);
				return true;
			},
		);
		assert.equal(ownerPid(dir), 100);
		lock.release();
		assert.equal(existsSync(lock.path), false);
		const next = acquireDataDirLock(dir, probe());
		lock.release();
		assert.equal(ownerPid(dir), 100, "a second release leaves the next owner alone");
		assert.throws(() => acquireDataDirLock(dir, probe({ pid: 200 })), LockHeld);
		next.release();
	}));

test("lock: SIGKILL frees the lock, also when the pid of the owner seems alive", { timeout: 30_000 }, () =>
	inDir(async (dir) => {
		const child = contender(dir);
		try {
			assert.equal(await child.result, "owner");
			assert.throws(() => acquireDataDirLock(dir), LockHeld);
		} finally {
			await child.kill();
		}
		assert.equal(ownerPid(dir), child.pid, "the record stays behind");
		const { host } = JSON.parse(readFileSync(join(dir, "owner.lock"), "utf8"));
		acquireDataDirLock(dir, probe({ host, startTime: () => undefined })).release();
	}),
);

test("lock: of several processes that start at once after a crash, exactly one is the owner", { timeout: 60_000 }, () =>
	inDir(async (dir) => {
		for (let round = 0; round < 2; round++) {
			const startAt = Date.now() + 2_500;
			const all = Array.from({ length: 4 }, () => contender(dir, startAt));
			try {
				const results = await Promise.all(all.map((one) => one.result));
				assert.deepEqual(results.sort(), ["LockHeld", "LockHeld", "LockHeld", "owner"]);
			} finally {
				await Promise.all(all.map((one) => one.kill()));
			}
		}
	}),
);

test("lock: a refusal frees the kernel lock again", () =>
	inDir((dir) => {
		oldRecord(dir);
		assert.throws(() => acquireDataDirLock(dir, probe({ startTime: () => "s1" })), /pid 1 /);
		acquireDataDirLock(dir, probe({ signal: dead })).release();
	}));

test("lock: a lock whose handle was dropped stays held", () =>
	inDir(async (dir) => {
		setFlagsFromString("--expose-gc");
		const gc = runInNewContext("gc") as () => void;
		acquireDataDirLock(dir, probe());
		for (let i = 0; i < 3; i++) {
			await delay(20);
			gc();
		}
		assert.throws(() => acquireDataDirLock(dir, probe({ pid: 200 })), LockHeld);
	}),
);

test("lock: an old record of a dead owner or a reused pid, and an old garbage file, are replaced", () =>
	inDir((dir) => {
		oldRecord(dir);
		acquireDataDirLock(dir, probe({ signal: dead })).release();
		// The pid is alive, but with another start time: another process has it now.
		oldRecord(dir);
		acquireDataDirLock(dir, probe({ startTime: () => "different" })).release();
		// The same for a process of another user, after a reboot.
		oldRecord(dir);
		acquireDataDirLock(dir, probe({ signal: otherUser, startTime: () => "different" })).release();
		const path = join(dir, "owner.lock");
		writeFileSync(path, "garbage");
		assert.throws(() => acquireDataDirLock(dir, probe()), LockHeld);
		const old = (Date.now() - 60_000) / 1000;
		utimesSync(path, old, old);
		acquireDataDirLock(dir, probe());
		assert.equal(ownerPid(dir), 100);
	}));

test("lock: an old record of a live process, another user's process and another host are respected", () =>
	inDir((dir) => {
		oldRecord(dir);
		const same = { startTime: () => "s1" };
		assert.throws(() => acquireDataDirLock(dir, probe(same)), /used by pid 1 /);
		assert.throws(() => acquireDataDirLock(dir, probe({ ...same, signal: otherUser })), /another user/);
		assert.throws(
			() => acquireDataDirLock(dir, probe({ signal: otherUser, startTime: () => undefined })),
			/another user/,
		);
		assert.throws(() => acquireDataDirLock(dir, probe({ host: "h2", signal: dead })), /host h1/);
		// A shared file system may not carry the kernel lock to another host.
		oldRecord(dir, { kernel: true });
		assert.throws(() => acquireDataDirLock(dir, probe({ host: "h2", signal: dead })), /host h1/);
		assert.equal(ownerPid(dir), 1);
	}));

test("lock: a record that another host writes or removes during the start is not replaced", () =>
	inDir((dir) => {
		const path = join(dir, "owner.lock");
		const other = { pid: 7, host: "h2", kernel: true };
		// The other host writes its record just before ours.
		const startTime = () => {
			oldRecord(dir, other);
			return "s100";
		};
		assert.throws(() => acquireDataDirLock(dir, probe({ startTime })), /host h2/);
		assert.equal(ownerPid(dir), 7);
		// The record goes away after our create failed on it: a new one can appear at any moment.
		writeFileSync(path, "garbage");
		let calls = 0;
		const now = () => {
			calls += 1;
			if (calls === 2) unlinkSync(path);
			return Date.now() + 60_000;
		};
		assert.throws(() => acquireDataDirLock(dir, probe({ now })), /changed the DATA_DIR lock file/);
		assert.equal(existsSync(path), false);
		acquireDataDirLock(dir, probe()).release();
	}));

test("lock: a record is replaced only under the takeover marker, and a stale marker is cleared", () =>
	inDir((dir) => {
		const marker = join(dir, "owner.lock.takeover");
		const markBy = (over: Record<string, unknown>) =>
			writeFileSync(marker, JSON.stringify({ pid: 1, host: "h1", startedAt: "", ...over }));
		// An older version creates the same marker exclusively, so it stays away while the old record is judged.
		oldRecord(dir);
		let markerPid: number | undefined;
		const signal = () => {
			markerPid = JSON.parse(readFileSync(marker, "utf8")).pid;
			dead();
		};
		acquireDataDirLock(dir, probe({ signal })).release();
		assert.equal(markerPid, 100);
		assert.equal(existsSync(marker), false, "marker removed");
		// Another host replaces an unreadable record: it is not ours to remove.
		const old = (Date.now() - 60_000) / 1000;
		const garbage = () => {
			writeFileSync(join(dir, "owner.lock"), "");
			utimesSync(join(dir, "owner.lock"), old, old);
		};
		garbage();
		markBy({ host: "h2", kernel: true });
		assert.throws(() => acquireDataDirLock(dir, probe()), /host h2/);
		assert.equal(readFileSync(join(dir, "owner.lock"), "utf8"), "");
		assert.ok(existsSync(marker), "the marker of the other host stays");
		// A crash during a takeover on this host leaves a marker: the free kernel lock shows that its process is gone.
		markBy({ kernel: true });
		acquireDataDirLock(dir, probe()).release();
		assert.equal(existsSync(marker), false);
		garbage();
		writeFileSync(marker, "{}");
		assert.throws(() => acquireDataDirLock(dir, probe()), LockHeld);
		utimesSync(marker, old, old);
		acquireDataDirLock(dir, probe()).release();
		assert.equal(existsSync(marker), false);
	}));
