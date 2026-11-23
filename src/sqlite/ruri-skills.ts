import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { ExecutionContext, Ports } from "../contracts/ports.js";
import { evidenceCardSchema, evidenceSchema } from "../contracts/schema.js";
import { artifactDigest, digest, requireThat } from "../service/identity.js";

const spaceSchema = z.strictObject({
	format: z.literal("skillsmith-ruri-catalog.v1"),
	id: z.string().regex(/^[a-f0-9]{32}$/),
	model: z.literal("cl-nagoya/ruri-v3-130m"),
	revision: z.string().regex(/^[a-f0-9]{40}$/),
	tokenizerDigest: z.string().regex(/^[a-f0-9]{64}$/),
	dimension: z.literal(512),
});
export type RuriSkillSpace = Readonly<z.infer<typeof spaceSchema>>;
export type EmbedRuriQuery = (
	query: string,
	signal: AbortSignal,
) => Promise<{ spaceId: string; vector: Float32Array }>;
type Source = NonNullable<Ports<unknown>["source"]>;
type Card = z.infer<typeof evidenceCardSchema>;
type Row = {
	ref: string;
	title: string;
	revision: number;
	digest: string;
	complete: number;
};

async function sourceCall<T>(
	operation: string,
	signal: AbortSignal,
	context: ExecutionContext | undefined,
	run: () => T | Promise<T>,
): Promise<T> {
	signal.throwIfAborted();
	await context?.reserve("sourceCalls");
	signal.throwIfAborted();
	const started = performance.now();
	let outcome: "ok" | "error" = "error";
	try {
		const result = await run();
		signal.throwIfAborted();
		outcome = "ok";
		return result;
	} finally {
		context?.noteCall?.({
			kind: "sourceCalls",
			operation,
			outcome,
			durationMs: performance.now() - started,
		});
	}
}

function card(row: Row): Card {
	return evidenceCardSchema.parse({
		ref: row.ref,
		title: row.title,
		version: {
			id: row.ref,
			version: String(row.revision),
			digest: row.digest,
			generation: 0,
		},
		status: "active",
		scope: "shared",
		complete: row.complete === 1,
		external: true,
	});
}

/** Opens a host-owned, read-only snapshot of public Skill documents and Ruri vectors. */
export function createSqliteRuriSkills(
	db: Database,
	embedQuery: EmbedRuriQuery,
) {
	const metadata = db
		.query<{ value: string }, []>(
			"SELECT value FROM ruri_catalog_metadata WHERE key='embeddingSpace'",
		)
		.get();
	requireThat(metadata, "ruri_catalog_metadata_missing");
	const space: RuriSkillSpace = Object.freeze(
		spaceSchema.parse(JSON.parse(metadata.value)),
	);
	const cardColumns = "ref,title,revision,digest,complete";
	const vectors = db.query<Row & { vector: Uint8Array }, []>(
		`SELECT ${cardColumns},vector FROM ruri_catalog_skills`,
	);
	const document = db.query<Row & { body: string }, [string]>(
		`SELECT ${cardColumns},body FROM ruri_catalog_skills WHERE ref=?`,
	);
	const searchSkills = (
		query: string,
		limit: number,
		signal: AbortSignal,
		context?: ExecutionContext,
	) =>
		sourceCall("ruri.search", signal, context, async () => {
			const text = query.trim();
			requireThat(text.length > 0 && text.length <= 512, "invalid_ruri_query");
			requireThat(
				Number.isInteger(limit) && limit >= 1 && limit <= 20,
				"invalid_ruri_limit",
			);
			const { spaceId, vector } = await embedQuery(text, signal);
			signal.throwIfAborted();
			requireThat(spaceId === space.id, "ruri_space_mismatch");
			requireThat(
				vector instanceof Float32Array && vector.length === space.dimension,
				"invalid_ruri_query_vector",
			);
			const queryNorm = Math.hypot(...vector);
			requireThat(
				Math.abs(queryNorm - 1) <= 0.001,
				"invalid_ruri_query_vector",
			);
			const hits: { row: Row; similarity: number }[] = [];
			for (const row of vectors.iterate()) {
				requireThat(
					row.vector.byteLength === space.dimension * 4,
					"invalid_ruri_catalog_vector",
				);
				const bytes = new DataView(
					row.vector.buffer,
					row.vector.byteOffset,
					row.vector.byteLength,
				);
				let dot = 0;
				let normSquared = 0;
				for (let index = 0; index < space.dimension; index++) {
					const value = bytes.getFloat32(index * 4, true);
					dot += value * vector[index]!;
					normSquared += value * value;
				}
				const norm = Math.sqrt(normSquared);
				requireThat(Math.abs(norm - 1) <= 0.001, "invalid_ruri_catalog_vector");
				hits.push({
					row,
					similarity: Math.max(-1, Math.min(1, dot / (norm * queryNorm))),
				});
			}
			return hits
				.sort(
					(a, b) =>
						b.similarity - a.similarity || (a.row.ref < b.row.ref ? -1 : 1),
				)
				.slice(0, limit)
				.map(({ row, similarity }) => ({ ...card(row), similarity }));
		});
	const read = (ref: string, signal: AbortSignal, context?: ExecutionContext) =>
		sourceCall("ruri.get", signal, context, () => {
			const row = document.get(ref);
			if (!row) return null;
			requireThat(
				artifactDigest(row.body) === row.digest,
				"ruri_skill_digest_mismatch",
			);
			return evidenceSchema.parse({ ...card(row), body: row.body });
		});
	const get: Source["get"] = async (ref, signal, context) => {
		const item = await read(ref, signal, context);
		requireThat(item, "ruri_skill_not_found");
		return item;
	};
	const source: Source = {
		meteredCalls: true,
		async search(query, limit, signal, context) {
			const ranked = await searchSkills(query, limit, signal, context);
			return {
				cards: ranked.map(({ similarity: _similarity, ...item }) => item),
				warnings: [],
				degraded: [],
				truncated: false,
			};
		},
		get,
		async validate(refs, signal, context) {
			for (const ref of refs) {
				if (!ref.external) return false;
				const item = await read(ref.ref, signal, context);
				if (!item?.complete || digest(item.version) !== digest(ref.version))
					return false;
			}
			return true;
		},
	};
	return { space, searchSkills, readSkill: get, source };
}
