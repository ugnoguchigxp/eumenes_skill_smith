import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createSqliteRuriSkills } from "../sqlite/index.js";
import { artifactDigest } from "../service/identity.js";

const id = "a".repeat(32);
const space = {
	format: "skillsmith-ruri-catalog.v1",
	id,
	model: "cl-nagoya/ruri-v3-130m",
	revision: "b".repeat(40),
	tokenizerDigest: "c".repeat(64),
	dimension: 512,
};
const vector = (first: number, second = 0) => {
	const values = new Float32Array(512);
	values.set([first, second]);
	return values;
};
const signal = new AbortController().signal;

test("Ruri Skill search ranks vectors and validates the read document version", async () => {
	using db = new Database(":memory:");
	db.exec(`
		CREATE TABLE ruri_catalog_metadata(key TEXT PRIMARY KEY,value TEXT);
		CREATE TABLE ruri_catalog_skills(ref TEXT PRIMARY KEY,title TEXT,revision INTEGER,digest TEXT,complete INTEGER,body TEXT,vector BLOB);
	`);
	db.query("INSERT INTO ruri_catalog_metadata VALUES('embeddingSpace',?)").run(
		JSON.stringify(space),
	);
	const put = db.query("INSERT INTO ruri_catalog_skills VALUES(?,?,?,?,?,?,?)");
	for (const [ref, title, values, complete] of [
		["a", "ふさわしい手順", vector(1), 1],
		["b", "ふさわしい例外", vector(0.8, 0.6), 0],
		["c", "キーワード", vector(0, 1), 1],
	] as const) {
		put.run(
			ref,
			title,
			1,
			artifactDigest(title),
			complete,
			title,
			new Uint8Array(values.buffer),
		);
	}
	const reserves: string[] = [];
	const queries: string[] = [];
	const context = {
		signal,
		reserve: async (kind: string) => {
			reserves.push(kind);
		},
	};
	let returnedSpace = id;
	const catalog = createSqliteRuriSkills(db, async (query) => {
		queries.push(query);
		return { spaceId: returnedSpace, vector: vector(1) };
	});
	const hits = await catalog.searchSkills(" キーワード ", 2, signal, context);
	expect(hits.map(({ ref }) => ref)).toEqual(["a", "b"]);
	expect(hits[0]?.similarity).toBe(1);
	expect(hits[1]?.similarity).toBeCloseTo(0.8);
	expect(queries).toEqual(["キーワード"]);
	const result = await catalog.source.search("キーワード", 1, signal, context);
	const original = await catalog.readSkill("a", signal, context);
	expect(result.cards[0]?.version).toEqual(original.version);
	expect(await catalog.source.validate([original], signal, context)).toBe(true);
	expect(await catalog.source.validate([hits[1]!], signal, context)).toBe(
		false,
	);
	expect(reserves).toEqual(Array.from({ length: 5 }, () => "sourceCalls"));
	db.query("DELETE FROM ruri_catalog_skills WHERE ref='a'").run();
	expect(await catalog.source.validate([original], signal)).toBe(false);
	db.query("UPDATE ruri_catalog_skills SET body='other' WHERE ref='c'").run();
	await expect(catalog.readSkill("c", signal)).rejects.toThrow(
		"ruri_skill_digest_mismatch",
	);
	returnedSpace = "other";
	await expect(catalog.searchSkills("キーワード", 1, signal)).rejects.toThrow(
		"ruri_space_mismatch",
	);
});
