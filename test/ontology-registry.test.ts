// Registry hardening: registration-time schema validation, recorded schema-version history with
// bump-only updates, deprecation of object and link types, and stricter object payload validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologySchemaError } from "../src/ontology/registry.ts";
import { OntologyStore, OntologyError } from "../src/ontology/store.ts";
import { nodeSqlite } from "../src/sqlite-node.ts";

function base() {
  let t = 1_000;
  const r = new OntologyRegistry(() => ++t);
  r.registerObjectType({ id: "Node", name: "Node", schemaVersion: 1, primaryKey: "id", metadata: { tags: ["infrastructure"] },
    properties: {
      id: { type: "string", required: true },
      area: { type: "string" },
      latency_ms: { type: "number" },
      online: { type: "boolean" },
      labels: { type: "array" },
      meta: { type: "object" },
    } });
  r.registerObjectType({ id: "Service", name: "Service", schemaVersion: 1, primaryKey: "id",
    properties: { id: { type: "string", required: true }, node_id: { type: "string" } } });
  r.registerLinkType({ id: "Node-hosts-Service", name: "hosts", sourceTypeId: "Node", targetTypeId: "Service", cardinality: "one-to-many" });
  return r;
}

const schemaErr = (re: RegExp) => (e: unknown) => e instanceof OntologySchemaError && re.test(e.message);

test("registry refuses malformed object types at registration", () => {
  const r = new OntologyRegistry();
  const ok = { id: "Node", name: "Node", schemaVersion: 1, primaryKey: "id", properties: { id: { type: "string" as const } } };
  assert.throws(() => r.registerObjectType({ ...ok, id: "bad id!" }), schemaErr(/id must match/));
  assert.throws(() => r.registerObjectType({ ...ok, id: "" }), schemaErr(/id must match/));
  assert.throws(() => r.registerObjectType({ ...ok, name: "  " }), schemaErr(/non-empty name/));
  assert.throws(() => r.registerObjectType({ ...ok, schemaVersion: 0 }), schemaErr(/schemaVersion must be a positive integer/));
  assert.throws(() => r.registerObjectType({ ...ok, schemaVersion: 1.5 }), schemaErr(/schemaVersion must be a positive integer/));
  assert.throws(() => r.registerObjectType({ ...ok, primaryKey: "nope" }), schemaErr(/primary key .* must be a declared property/));
  assert.throws(() => r.registerObjectType({ ...ok, properties: { id: { type: "string" }, flag: { type: "boolean" } }, primaryKey: "flag" }),
    schemaErr(/primary key flag must be a string or number property/));
  assert.throws(() => r.registerObjectType({ ...ok, properties: { id: { type: "string" }, x: { type: "date" as any } } }),
    schemaErr(/unknown type/));
  assert.throws(() => r.registerObjectType({ ...ok, properties: { id: { type: "string" }, "bad-name": { type: "string" } } }),
    schemaErr(/invalid property name/));
  assert.throws(() => r.registerObjectType({ ...ok, properties: { id: { type: "string", required: "yes" as any } } }),
    schemaErr(/required must be a boolean/));
  assert.throws(() => r.registerObjectType({ ...ok, metadata: { tags: "infra" as any } }), schemaErr(/tags must be an array/));
  assert.throws(() => r.registerObjectType({ ...ok, metadata: [] as any }), schemaErr(/metadata must be an object/));
  // Nothing invalid was stored.
  assert.deepEqual(r.listObjectTypes(), []);
  // A valid type registers and its history starts with the registration.
  r.registerObjectType(ok);
  assert.deepEqual(r.getObjectTypeHistory("Node").map((h) => h.schemaVersion), [1]);
  assert.equal(r.getObjectTypeHistory("Node")[0].change, "registered");
});

test("registry refuses malformed link, metric and action types", () => {
  const r = base();
  assert.throws(() => r.registerLinkType({ id: "L", name: "l", sourceTypeId: "Node", targetTypeId: "Service", cardinality: "one-to-some" as any }),
    schemaErr(/unknown cardinality/));
  assert.throws(() => r.registerLinkType({ id: "L", name: "", sourceTypeId: "Node", targetTypeId: "Service", cardinality: "one-to-many" }),
    schemaErr(/non-empty name/));
  assert.throws(() => r.registerLinkType({ id: "Node-hosts-Service", name: "dup", sourceTypeId: "Node", targetTypeId: "Service", cardinality: "one-to-many" }),
    /already exists/);
  assert.throws(() => r.registerMetricDefinition({ id: "m", name: "M", targetTypeId: "Node", computation: "" }), schemaErr(/needs a computation/));
  assert.throws(() => r.registerMetricDefinition({ id: "m", name: "M", targetTypeId: "Ghost", computation: "count(*)" }),
    schemaErr(/Target object type does not exist/));
  assert.throws(() => r.registerActionType({ id: "a", name: "A", targetTypeId: "Node", parameters: { x: { type: "blob" as any } } }),
    schemaErr(/unknown type/));
  assert.throws(() => r.registerActionType({ id: "a", name: "A", targetTypeId: "Node", parameters: {}, preconditions: [""] }),
    schemaErr(/preconditions must be an array of names/));
  assert.equal(r.listMetricDefinitions().length, 0);
  assert.equal(r.listActionTypes().length, 0);
});

test("updateObjectType bumps the version, records history and refuses breaking changes by default", () => {
  const r = base();
  const v2 = r.updateObjectType("Node", { properties: { ...r.getObjectType("Node")!.properties, firmware: { type: "string" } }, change: "add firmware" });
  assert.equal(v2.schemaVersion, 2);
  assert.equal(r.getObjectType("Node")!.properties.firmware.type, "string");
  const hist = r.getObjectTypeHistory("Node");
  assert.deepEqual(hist.map((h) => [h.schemaVersion, h.change]), [[1, "registered"], [2, "add firmware"]]);
  assert.ok(hist[1].at > hist[0].at);

  // Version must increase; an explicit larger version is kept.
  assert.throws(() => r.updateObjectType("Node", { name: "N", schemaVersion: 2 }), schemaErr(/schemaVersion must increase/));
  assert.throws(() => r.updateObjectType("Node", { name: "N", schemaVersion: 1 }), schemaErr(/schemaVersion must increase/));
  const v5 = r.updateObjectType("Node", { name: "Node v5", schemaVersion: 5 });
  assert.equal(v5.schemaVersion, 5);
  assert.equal(v5.name, "Node v5");

  // Removing a property or changing its type is breaking.
  const props = { ...r.getObjectType("Node")!.properties };
  delete props.area;
  assert.throws(() => r.updateObjectType("Node", { properties: props }), schemaErr(/Breaking schema change.*area removed/));
  assert.throws(() => r.updateObjectType("Node", { properties: { ...props, area: { type: "string" }, latency_ms: { type: "string" } } }),
    schemaErr(/latency_ms type changed number -> string/));
  // The primary key cannot be removed or retyped even with allowBreaking.
  const noPk = { ...r.getObjectType("Node")!.properties };
  delete noPk.id;
  assert.throws(() => r.updateObjectType("Node", { properties: noPk }, { allowBreaking: true }), schemaErr(/primary key .* must be a declared property/));
  assert.throws(() => r.updateObjectType("Node", { properties: { ...r.getObjectType("Node")!.properties, id: { type: "number" } } }, { allowBreaking: true }),
    schemaErr(/Primary key id of Node cannot change type/));
  // The registry was not changed by the refused updates.
  assert.equal(r.getObjectType("Node")!.schemaVersion, 5);
  assert.equal(r.getObjectType("Node")!.properties.latency_ms.type, "number");
  // An explicit breaking change succeeds when asked for, and is recorded.
  const v6 = r.updateObjectType("Node", { properties: { ...r.getObjectType("Node")!.properties, area: { type: "number" } }, change: "area as code" },
    { allowBreaking: true });
  assert.equal(v6.schemaVersion, 6);
  assert.equal(v6.properties.area.type, "number");
  assert.equal(r.getObjectTypeHistory("Node").at(-1)!.change, "area as code");
  assert.throws(() => r.updateObjectType("Ghost", { name: "x" }), schemaErr(/does not exist/));
});

test("deprecation is recorded and refuses writes to objects and links of deprecated types", async () => {
  const r = base();
  let t = 50_000;
  const s = new OntologyStore(r, nodeSqlite(), () => ++t);
  await s.init();
  await s.putObject("Node", { id: "n1", area: "gcpvj" });
  await s.putObject("Service", { id: "s1", node_id: "n1" });

  const dep = r.deprecateObjectType("Node", true, "replaced by Gateway");
  assert.equal(dep.deprecated, true);
  assert.equal(r.getObjectTypeHistory("Node").at(-1)!.change, "replaced by Gateway");
  // Reads still work for history, writes are refused.
  assert.equal((await s.getObject("Node", "n1"))?.data.area, "gcpvj");
  await assert.rejects(s.putObject("Node", { id: "n2" }), (e) => e instanceof OntologyError && e.code === "deprecated_type");
  // Validation reports deprecation too.
  assert.equal(r.validateObject("Node", { id: "n3" }).valid, false);
  assert.ok(r.validateObject("Node", { id: "n3" }).errors.some((x) => /deprecated/.test(x)));

  const restored = r.deprecateObjectType("Node", false, "restored");
  assert.equal(restored.deprecated, undefined);
  await s.putObject("Node", { id: "n2" });

  r.deprecateLinkType("Node-hosts-Service", true, "use Node-runs-Service");
  assert.equal(r.getLinkType("Node-hosts-Service")!.deprecated, true);
  await assert.rejects(s.link("Node-hosts-Service", "n1", "s1"), (e) => e instanceof OntologyError && e.code === "deprecated_link_type");
  assert.equal(r.getLinkTypeHistory("Node-hosts-Service").at(-1)!.change, "use Node-runs-Service");
  assert.throws(() => r.deprecateLinkType("Ghost"), schemaErr(/does not exist/));
});

test("validateObject checks unknown properties, object/array shapes and finite numbers", () => {
  const r = base();
  const ok = r.validateObject("Node", { id: "n1", latency_ms: 12.5, online: true, labels: ["a"], meta: { k: 1 } });
  assert.deepEqual(ok, { valid: true, errors: [] });
  assert.ok(r.validateObject("Node", { id: "n1", colour: "blue" }).errors.includes("Unknown property: colour"));
  assert.ok(r.validateObject("Node", { id: "n1", meta: [1, 2] }).errors.includes("Property meta must be an object"));
  assert.ok(r.validateObject("Node", { id: "n1", labels: "a,b" }).errors.includes("Property labels must be an array"));
  assert.ok(r.validateObject("Node", { id: "n1", latency_ms: Number.POSITIVE_INFINITY }).errors.some((e) => /finite number/.test(e)));
  assert.ok(r.validateObject("Node", { id: "x".repeat(4097) }).errors.some((e) => /exceeds 4096 characters/.test(e)));
  assert.ok(r.validateObject("Node", {}).errors.includes("Missing required property: id"));
  assert.equal(r.validateObject("Node", null as any).valid, false);
  assert.equal(r.validateObject("Ghost", { id: "x" }).valid, false);
  // Returned types are copies: mutating them cannot change the registry.
  const copy = r.getObjectType("Node")!;
  copy.properties.id.type = "number";
  copy.deprecated = true;
  assert.equal(r.getObjectType("Node")!.properties.id.type, "string");
  assert.equal(r.getObjectType("Node")!.deprecated, undefined);
});

test("registering a duplicate object type id is rejected and keeps the original", () => {
  const r = base();
  assert.throws(() => r.registerObjectType({ id: "Node", name: "Node2", schemaVersion: 1, primaryKey: "id",
    properties: { id: { type: "string", required: true } } }), (e) => e instanceof OntologySchemaError);
  assert.equal(r.getObjectType("Node")?.name, "Node");
});

test("restoring a deprecated object and link type clears the flag and records history", () => {
  const r = base();
  r.deprecateObjectType("Node");
  assert.equal(r.getObjectType("Node")!.deprecated, true);
  r.deprecateObjectType("Node", false, "restored");
  assert.equal(r.getObjectType("Node")!.deprecated, undefined);
  assert.equal(r.getObjectTypeHistory("Node").at(-1)!.change, "restored");
  r.deprecateLinkType("Node-hosts-Service");
  r.deprecateLinkType("Node-hosts-Service", false, "restored");
  assert.equal(r.getLinkType("Node-hosts-Service")!.deprecated, undefined);
});

test("registering a link type with an unknown source or target object type is rejected", () => {
  const r = base();
  assert.throws(() => r.registerLinkType({ id: "Ghost-owns-Service", name: "owns", sourceTypeId: "Ghost", targetTypeId: "Service", cardinality: "one-to-many" }),
    (e) => e instanceof OntologySchemaError);
  assert.throws(() => r.registerLinkType({ id: "Node-owns-Ghost", name: "owns", sourceTypeId: "Node", targetTypeId: "Ghost", cardinality: "one-to-many" }),
    (e) => e instanceof OntologySchemaError);
  assert.equal(r.getLinkType("Ghost-owns-Service"), undefined);
});

test("registry refuses a schema version that does not increase", () => {
  const r = base();
  assert.throws(() => r.updateObjectType("Node", { schemaVersion: 1 }), OntologySchemaError);
  assert.equal(r.getObjectType("Node")?.schemaVersion, 1);
  assert.equal(r.getObjectTypeHistory("Node").length, 1);
});

test("metric registration rejects duplicates, unknown targets and empty computations", () => {
  const r = base();
  const m = { id: "avg_latency", name: "Avg latency", targetTypeId: "Node", computation: "avg(latency_ms)" } as any;
  r.registerMetricDefinition(m);
  assert.throws(() => r.registerMetricDefinition(m), schemaErr(/already exists/));
  assert.throws(() => r.registerMetricDefinition({ ...m, id: "m2", targetTypeId: "Nope" }), schemaErr(/Target object type does not exist/));
  assert.throws(() => r.registerMetricDefinition({ ...m, id: "m3", computation: "  " }), schemaErr(/needs a computation/));
  assert.equal(r.listMetricDefinitions().length, 1);
});

test("registering a duplicate object type is rejected and keeps the original", () => {
  const r = base();
  const before = r.getObjectType("Node");
  assert.throws(() => r.registerObjectType({ ...(before as any) }), (e) => e instanceof OntologySchemaError);
  assert.equal(r.getObjectType("Node")?.schemaVersion, before?.schemaVersion);
});

test("putObject rejects an unknown property and persists nothing", async () => {
  const r = base();
  const s = new OntologyStore(r, nodeSqlite(), () => 1);
  await s.init();
  await assert.rejects(s.putObject("Node", { id: "nx", colour: "grey" }), (e) => e instanceof OntologyError);
  assert.equal(await s.getObject("Node", "nx"), undefined);
});

test("restoring a deprecated object type clears the flag and allows writes again", async () => {
  const r = base();
  const s = new OntologyStore(r, nodeSqlite());
  await s.init();
  r.deprecateObjectType("Node");
  await assert.rejects(s.putObject("Node", { id: "n9" }), (e) => e instanceof OntologyError && e.code === "deprecated_type");
  const back = r.deprecateObjectType("Node", false, "restored");
  assert.equal(back.deprecated, undefined);
  await s.putObject("Node", { id: "n9" });
});

test("primary key must be a string/number property and defaults to id", () => {
  const r = new OntologyRegistry(() => 1);
  assert.throws(
    () => r.registerObjectType({ id: "Bad", name: "Bad", schemaVersion: 1, primaryKey: "flag", properties: { flag: { type: "boolean" } } }),
    schemaErr(/primary key flag must be a string or number/),
  );
  assert.equal(r.getObjectType("Bad"), undefined);
  r.registerObjectType({ id: "Ok", name: "Ok", schemaVersion: 1, properties: { id: { type: "string", required: true } } } as any);
  assert.equal(r.getObjectType("Ok")?.primaryKey, "id");
});

test("deprecating an unknown object or link type is rejected", () => {
  const r = base();
  assert.throws(() => r.deprecateObjectType("Nope"));
  assert.throws(() => r.deprecateLinkType("Nope"));
});

test("registry refuses a duplicate link type id", () => {
  const r = base();
  assert.throws(() => r.registerLinkType({ id: "Node-hosts-Service", name: "hosts", sourceTypeId: "Node", targetTypeId: "Service", cardinality: "one-to-many" }));
});

test("registry lists object and link types after registration", () => {
  const r = base();
  assert.deepEqual(r.listObjectTypes().map((t) => t.id).sort(), ["Node", "Service"]);
  assert.deepEqual(r.listLinkTypes().map((l) => l.id), ["Node-hosts-Service"]);
  assert.equal(r.getObjectType("Missing"), undefined);
});

test("registry refuses a duplicate object type id and keeps the original", () => {
  const r = base();
  assert.throws(() => r.registerObjectType({ id: "Node", name: "Other", schemaVersion: 1, primaryKey: "id", properties: { id: { type: "string", required: true } } } as any));
  assert.equal(r.getObjectType("Node")?.name, "Node");
});

test("deprecating then undeprecating a link type records history and flips the flag", () => {
  const r = base();
  const before = r.getLinkTypeHistory("Node-hosts-Service").length;
  assert.equal(r.deprecateLinkType("Node-hosts-Service").deprecated, true);
  assert.equal(!!r.deprecateLinkType("Node-hosts-Service", false).deprecated, false);
  assert.ok(r.getLinkTypeHistory("Node-hosts-Service").length > before);
});

test("deprecating an unknown object or link type is refused", () => {
  const r = base();
  assert.throws(() => r.deprecateObjectType("Ghost", true));
  assert.throws(() => r.deprecateLinkType("Ghost-link", true));
});
