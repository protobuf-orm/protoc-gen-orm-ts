import { describe, expect, test } from "vitest";
import * as client from "@/gen/names/client.g";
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
