import { create } from "@bufbuild/protobuf";
import { expect, test } from "vitest";
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { IDBFactory } from "fake-indexeddb";
import { queries as queriesOfA } from "@/gen/shared/a/client.g";
import * as A from "@/gen/shared/a/db.g";
import { UserSchema as UserOfA } from "@/gen/shared/a_pb";
import { queries as queriesOfB } from "@/gen/shared/b/client.g";
import * as B from "@/gen/shared/b/db.g";
import { UserSchema as UserOfB } from "@/gen/shared/b_pb";

test("two packages have a table each, though the entities are named the same", async () => {
	const db = new Dexie("test", { indexedDB: new IDBFactory() }) as A.Db & B.Db;
	db.version(1).stores({ ...A.schemas(), ...B.schemas() });
	expect(db.tables.map((t) => t.name).sort()).toEqual([
		"shared.a.User",
		"shared.b.User",
	]);

	const a = create(UserOfA, { id: new Uint8Array(16), onlyInA: "a" });
	const b = create(UserOfB, {
		id: new Uint8Array(16).fill(1),
		onlyInB: "b",
		origin: { id: a.id },
	});
	const ofA = new A.DbService["shared.a.User"](db);
	const ofB = new B.DbService["shared.b.User"](db);
	await ofA._insert(a);
	await ofB._insert(b);

	for (const ref of queriesOfA["shared.a.UserService"].refs(a)) {
		expect(await ofA.get({ ref })).toEqual(a);
	}
	for (const ref of queriesOfB["shared.b.UserService"].refs(b)) {
		expect(await ofB.get({ ref })).toEqual(b);
	}
});
