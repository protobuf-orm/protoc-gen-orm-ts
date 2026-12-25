import { create } from "@bufbuild/protobuf";
import { describe, expect, test } from "vitest";
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { IDBFactory } from "fake-indexeddb";
import * as client from "@/gen/names/client.g";
import * as DbDb from "@/gen/names/db.db.g";
import * as Names from "@/gen/names/db.g";
import { DbSchema } from "@/gen/names/names_pb";
import { ClassService, QueriesService } from "@/gen/names/names_svc.g_pb";

// That the names are ones TypeScript takes is what the type-check says of
// them, and what is here is that they are where a caller would look.
describe("a service whose name is taken", () => {
	test("is found by a name of its own", () => {
		expect(client.class$).toBe(ClassService.method);
		expect(client.queries$).toBe(QueriesService.method);
	});
	test("is among the queries by the name it has", () => {
		const q = client.queries["names.ClassService"];
		expect(q.rpc.get.desc).toBe(ClassService.method.get);
	});
});

describe("an entity whose name is taken", () => {
	test("has its table", async () => {
		const db = new Dexie("test", { indexedDB: new IDBFactory() }) as Names.Db;
		db.version(1).stores(Names.schemas());
		const svc = new Names.DbService["names.Db"](db);
		expect(svc).toBeInstanceOf(DbDb.TableService);

		const v = create(DbSchema, { id: new Uint8Array(16) });
		await svc._insert(v);
		const ref = { key: { case: "id", value: v.id } } as const;
		expect(await svc.get({ ref })).toEqual(v);
	});
	test("is a table beside every other", () => {
		expect(Object.keys(Names.schemas())).toEqual(Object.keys(Names.DbService));
		expect(Object.keys(Names.schemas())).toContain("names.DbClient");
	});
});
