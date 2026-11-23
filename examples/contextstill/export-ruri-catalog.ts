/** Project a ContextStill backup and its public snapshot into a SkillSmith Ruri catalog. */
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, linkSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { artifactDigest } from "../../src/service/identity.js";
import { ContextStillFixture } from "./database.js";
import { itemSchema, TRUST } from "./contracts.js";

const [backupPath, snapshotPath, destination] = process.argv.slice(2);
if (!backupPath || !snapshotPath || !destination)
	throw Error("usage: export-ruri-catalog <backup> <public-snapshot> <output>");
const target = resolve(destination);
if (existsSync(target)) throw Error("catalog_output_exists");
const directory = mkdtempSync(join(dirname(target), ".ruri-catalog-"));
const temporary = join(directory, "catalog.sqlite");
const source = new Database(backupPath, { readonly: true });
const projection = new Database(snapshotPath, { readonly: true });
const fixture = new ContextStillFixture(snapshotPath);
const db = new Database(temporary, { create: true });
try {
	chmodSync(temporary, 0o600);
	const spaces = source
		.query<{ space_key: string; descriptor_json: string }, []>(
			"SELECT space_key,descriptor_json FROM vector_spaces WHERE model_id='cl-nagoya/ruri-v3-130m' AND dimension=512",
		)
		.all();
	if (spaces.length !== 1) throw Error("ruri_space_ambiguous_or_missing");
	const space = spaces[0]!;
	const descriptor = JSON.parse(space.descriptor_json);
	const metadata = {
		format: "skillsmith-ruri-catalog.v1",
		id: space.space_key,
		model: descriptor.model.id,
		revision: descriptor.model.revision,
		tokenizerDigest: descriptor.tokenization.tokenizerDigest,
		dimension: descriptor.dimension,
	};
	db.exec(`
		CREATE TABLE ruri_catalog_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE ruri_catalog_skills(
			ref TEXT PRIMARY KEY, title TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
			digest TEXT NOT NULL, complete INTEGER NOT NULL CHECK(complete IN (0,1)),
			body TEXT NOT NULL, vector BLOB NOT NULL CHECK(length(vector)=2048)
		);
	`);
	const rows = source.query<
		{
			handle: string;
			revision: number;
			content_digest: string;
			vector: Uint8Array;
		},
		[string]
	>(`
		SELECT k.handle,k.revision,k.content_digest,v.vector FROM knowledge_items k
		JOIN vectors v ON v.owner_kind='knowledge' AND v.owner_id=k.id
		WHERE k.scope='global' AND k.space IN ('coding','general','eumenes')
		  AND k.status='active' AND k.retrieval='searchable' AND length(k.skill_name)>0
		  AND v.space_key=? AND v.content_digest=k.content_digest
		  AND v.origin='larm' AND v.verification='verified'
		ORDER BY k.handle
	`);
	const item = projection.query<
		{ revision: number; document_json: string },
		[string]
	>(
		"SELECT revision,document_json FROM items WHERE handle=? AND kind='knowledge' AND status='active' AND retrieval='searchable'",
	);
	const put = db.query("INSERT INTO ruri_catalog_skills VALUES(?,?,?,?,?,?,?)");
	let count = 0;
	let incomplete = 0;
	db.transaction(() => {
		db.query("INSERT INTO ruri_catalog_metadata VALUES(?,?)").run(
			"embeddingSpace",
			JSON.stringify(metadata),
		);
		for (const row of rows.iterate(space.space_key)) {
			const projected = item.get(row.handle);
			if (!projected || projected.revision !== row.revision)
				throw Error("ruri_snapshot_revision_mismatch");
			const publicItem = itemSchema.parse(JSON.parse(projected.document_json));
			if (publicItem.kind !== "knowledge" || publicItem.handle !== row.handle)
				throw Error("ruri_snapshot_item_mismatch");
			const passage = [publicItem.situation, publicItem.title, publicItem.body]
				.filter((part, index) => index !== 0 || part !== "")
				.join("\n");
			if (artifactDigest(passage) !== row.content_digest)
				throw Error("ruri_snapshot_passage_mismatch");
			const encode = (body: typeof publicItem, contentTruncated: boolean) =>
				JSON.stringify({
					contractVersion: "contextstill-knowledge.v1",
					trust: TRUST,
					item: { ...body, revision: row.revision, contentTruncated },
				});
			let body = encode(publicItem, false);
			let complete = !publicItem.evidenceTruncated;
			if (body.length > 32768) {
				const preview = fixture.get(row.handle)?.item;
				if (!preview || preview.kind !== "knowledge")
					throw Error("ruri_snapshot_preview_missing");
				body = encode(preview, true);
				complete = false;
			}
			if (body.length > 32768) throw Error("ruri_snapshot_preview_too_large");
			put.run(
				"contextstill:" + row.handle,
				publicItem.title.trim().slice(0, 500),
				row.revision,
				artifactDigest(body),
				Number(complete),
				body,
				row.vector,
			);
			count++;
			incomplete += Number(!complete);
		}
		if (!count) throw Error("ruri_catalog_empty");
	})();
	if (
		db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()
			?.integrity_check !== "ok"
	)
		throw Error("ruri_catalog_integrity_failed");
	db.close();
	linkSync(temporary, target);
	console.log(
		JSON.stringify({ catalog: target, count, incomplete, space: metadata }),
	);
} finally {
	db.close();
	fixture.close();
	projection.close();
	source.close();
	rmSync(directory, { recursive: true, force: true });
}
