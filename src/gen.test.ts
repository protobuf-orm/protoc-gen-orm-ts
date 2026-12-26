import { create } from "@bufbuild/protobuf";
import { timestampNow } from "@bufbuild/protobuf/wkt";
import { Code } from "@connectrpc/connect";
import { describe, expect, test } from "vitest";
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { IDBFactory } from "fake-indexeddb";
import * as AccountDb from "@/gen/apptest/account.db.g";
import {
	type Account,
	AccountSchema,
	OrgSchema,
	PageSchema,
} from "@/gen/apptest/account_pb";
import { queries } from "@/gen/apptest/client.g";
import * as DeviceDb from "@/gen/apptest/device.db.g";
import { DeviceSchema } from "@/gen/apptest/device_pb";
import * as NoteDb from "@/gen/apptest/note.db.g";
import { NoteSchema } from "@/gen/apptest/note_pb";
import * as OrgDb from "@/gen/apptest/org.db.g";
import * as PageDb from "@/gen/apptest/page.db.g";
import * as UserDb from "@/gen/apptest/user.db.g";
import { UserSchema } from "@/gen/apptest/user_pb";
import { uuid } from ".";

// biome-ignore lint/style/noNonNullAssertion: every caller gives a UUID.
const u = (v: string) => uuid.str_u8(v)!;
const U1 = u("b45df899-1672-44fe-8d07-7ca1f9dabc62");
const U2 = u("fff7ed22-8ad5-4e7b-b976-9d1e8ea74021");
const U3 = u("0c5e2f0a-3a0f-4e0e-9d0a-2b1f4a1c7d10");
const U4 = u("5d1b7a5e-6a0e-4a53-8f0e-0c1b5a7f2e33");

const ConstraintError = { name: "ConstraintError" };

// A generated module: what a `<entity>.db.g.ts` exports.
type Module<S> = {
	TableName: string;
	Schema: string;
	TableService: new (db: any) => S;
};

function open<S>(m: Module<S>): S {
	const db = new Dexie("test", { indexedDB: new IDBFactory() });
	db.version(1).stores({ [m.TableName]: m.Schema });
	return new m.TableService(db);
}

describe("names of more than one word", () => {
	const v: Account = create(AccountSchema, {
		accountId: U1,
		emailAddress: "hal@example.com",
		externalId: U2,
		displayName: "HAL",
		homeOrg: { orgId: U3 },
	});

	test("get by a uuid key", async () => {
		const svc = open(OrgDb);
		const org = create(OrgSchema, { orgId: U1, displayName: "Holiday" });
		await svc._insert(org);
		const ref = { key: { case: "orgId", value: U1 } } as const;
		expect(await svc.get({ ref })).toEqual(org);
	});
	test("get by a string key", async () => {
		const svc = open(PageDb);
		const page = create(PageSchema, { pageSlug: "home" });
		await svc._insert(page);
		const ref = { key: { case: "pageSlug", value: "home" } } as const;
		expect(await svc.get({ ref })).toEqual(page);
	});
	// The reference is written by `client.g.ts` and read by `*.db.g.ts`, so the
	// two have to name its members the same: key, unique fields and index.
	test("get by every reference the client makes", async () => {
		const svc = open(AccountDb);
		await svc._insert(v);
		const refs = queries["apptest.AccountService"].refs(v);
		expect(refs.map((r) => r?.key?.case)).toEqual([
			"accountId",
			"emailAddress",
			"externalId",
			"byName",
		]);
		for (const ref of refs) {
			expect(await svc.get({ ref }), ref?.key?.case).toEqual(v);
		}
	});
	test("a unique field is unique", async () => {
		const svc = open(AccountDb);
		await svc._insert(v);
		const w = { ...v, accountId: U4, displayName: "other" };
		await expect(
			svc._insert(create(AccountSchema, { ...w, externalId: U4 })),
		).rejects.toMatchObject(ConstraintError);
		await expect(
			svc._insert(create(AccountSchema, { ...w, emailAddress: "other" })),
		).rejects.toMatchObject(ConstraintError);
	});
});

describe("an edge that is not set", () => {
	const v = create(AccountSchema, {
		accountId: U1,
		emailAddress: "hal@example.com",
		externalId: U2,
		displayName: "HAL",
	});

	test("is stored and read", async () => {
		const svc = open(AccountDb);
		await svc._insert(v);
		const ref = { key: { case: "accountId", value: U1 } } as const;
		const w = await svc.get({ ref });
		expect(w).toEqual(v);
		expect(w.homeOrg).toBeUndefined();
	});
	// As a unique index of a database does not compare a row with NULL in it.
	test("holds no place in a unique index", async () => {
		const svc = open(AccountDb);
		await svc._insert(v);
		const other = { accountId: U3, emailAddress: "other", externalId: U4 };
		await svc._insert(create(AccountSchema, { ...v, ...other }));
	});
});

describe("a unique index of more than one property", () => {
	test("is unique", async () => {
		const svc = open(UserDb);
		const user = (id: Uint8Array, alias: string, tenant: Uint8Array) =>
			create(UserSchema, { id, alias, tenant: { id: tenant } });
		await svc._insert(user(U1, "hal", U3));
		await svc._insert(user(U2, "hal", U4));
		await svc._insert(user(U3, "dave", U3));
		await expect(svc._insert(user(U4, "hal", U3))).rejects.toMatchObject(
			ConstraintError,
		);
	});
	test("lets go of what it does not cover, a row that is erased", async () => {
		const svc = open(NoteDb);
		const v = { id: U1, alias: "a", serial: "1", dateErased: timestampNow() };
		await svc._insert(create(NoteSchema, v));
		// Its alias is free, for being erased; its serial is not.
		await svc._insert(create(NoteSchema, { id: U2, alias: "a", serial: "2" }));
		await expect(
			svc._insert(create(NoteSchema, { id: U3, alias: "b", serial: "1" })),
		).rejects.toMatchObject(ConstraintError);
	});
});

describe("a uuid in more than one key", () => {
	const v = create(DeviceSchema, {
		id: U1,
		tenant: { id: U2 },
		token: U3,
		alias: "hal",
		name: "HAL",
	});

	test("is converted once", async () => {
		const svc = open(DeviceDb);
		await svc._insert(v);
		expect(await svc._table.toArray()).toMatchObject([
			{
				id: uuid.u8_str(U1),
				tenant: { id: uuid.u8_str(U2) },
				token: uuid.u8_str(U3),
			},
		]);
	});
	test("get by every reference the client makes", async () => {
		const svc = open(DeviceDb);
		await svc._insert(v);
		const refs = queries["apptest.DeviceService"].refs(v);
		expect(refs.map((r) => r?.key?.case)).toEqual([
			"id",
			"token",
			"byAlias",
			"byName",
		]);
		for (const ref of refs) {
			expect(await svc.get({ ref }), ref?.key?.case).toEqual(v);
		}
	});
});

describe("a uuid that is not one", () => {
	const bad = new Uint8Array(3);
	const invalid = {
		code: Code.InvalidArgument,
		rawMessage: expect.stringMatching(/invalid key$/),
	};

	test("is refused as the key", async () => {
		const ref = { key: { case: "id", value: bad } } as const;
		await expect(open(DeviceDb).get({ ref })).rejects.toMatchObject(invalid);
	});
	test("is refused as a unique field", async () => {
		const ref = { key: { case: "token", value: bad } } as const;
		await expect(open(DeviceDb).get({ ref })).rejects.toMatchObject(invalid);
	});
	test("is refused as a part of an index", async () => {
		const tenant = (id: Uint8Array) => ({
			key: { case: "id" as const, value: id },
		});
		for (const value of [
			{ name: "HAL", token: bad, tenant: tenant(U2) },
			{ name: "HAL", token: U3, tenant: tenant(bad) },
			{ name: "HAL", tenant: tenant(U2) },
		]) {
			const ref = { key: { case: "byName", value } } as const;
			await expect(open(DeviceDb).get({ ref })).rejects.toMatchObject(invalid);
		}
	});
});
