# protoc-gen-orm-ts

The web side of the [protobuf-orm](https://github.com/protobuf-orm/protobuf-orm)
contract, in two parts:

- **`protoc-gen-orm-ts`**, a `protoc`/`buf` plugin that writes one TypeScript
  declaration for each entity of a schema: its key, its version, its edges and
  where its contract is. It writes no behaviour.
- **`@protobuf-orm/runtime`**, which reads those declarations and implements the
  behaviour once, for every entity.

## The plugin

### What it writes

From this schema

```proto
// shop/v1/item.proto
package shop.v1;

message Item {
  string stock_code = 1 [(orm.field) = {key: true}];
  Shelf shelf = 2 [(orm.edge) = {nullable: true}];
  repeated Shelf seen_on = 3 [(orm.edge) = {}];
  bytes batch_id = 4 [(orm.field) = {type: TYPE_UUID}];
  google.protobuf.Timestamp date_updated = 5 [(orm.field) = {version: {}}];

  option (orm.message) = {rpc: {add: {}, get: {}, patch: {}, erase: {}}};
}
```

it writes, in `entities.g.ts`, beside what the other entities have:

```ts
import type { EntityDesc } from '@protobuf-orm/runtime'

import { ItemSchema } from './shop/v1/item_pb.js'
import { ItemRefSchema, ItemSelectSchema, ItemService } from './shop/v1/item_svc.g_pb.js'

/** shop.v1.Item */
export const Item = {
	typeName: 'shop.v1.Item',
	schema: ItemSchema,
	key: 'stockCode',
	version: 'dateUpdated',
	refs: [
		{ field: 'shelf', to: 'shop.v1.Shelf' },
		{ field: 'seenOn', to: 'shop.v1.Shelf', list: true },
	],
	ids: ['batchId'],
	ref: ItemRefSchema,
	select: ItemSelectSchema,
	service: ItemService,
} as const satisfies EntityDesc

/** Every entity of the schema. */
export const entities = [
	Item,
	Shelf,
] as const
```

| Property | What it is | Left out when |
| --- | --- | --- |
| `typeName` | The entity's full name. | |
| `schema` | Its protobuf-es descriptor. | |
| `key` | The field that is its key. | |
| `version` | The field that is its version. | it has none |
| `erased` | The field that says a row is erased. | it has none |
| `refs` | Its edges, and the full name of the entity each points at. | it has none |
| `ids` | Its `bytes` fields that the schema types as UUID, lists of them included. | it has none |
| `ref`, `select` | `<Entity>Ref` and `<Entity>Select` of its contract. | the contract has no such message |
| `service` | `<Entity>Service` of its contract. | there is no contract |

A field is named as protobuf-es names it: the property of the message, `$`
included where protobuf-es adds one (`value_of` is `valueOf$`), or, for the
member of a oneof, the oneof's `case`.

An entity is exported by its own name. What is imported for it is imported under
another name where that one is taken.

### The pipeline

```
schema (.proto) ── protoc-gen-orm-service ──> contracts (_svc.g.proto)
schema + contracts ── protoc-gen-es ──> *_pb.ts
schema + contracts ── protoc-gen-orm-ts ──> entities.g.ts, which imports *_pb.ts
```

```yaml
# buf.gen.yaml
version: v2
plugins:
  - local: [go, run, github.com/protobuf-orm/protoc-gen-orm-service]
    out: proto
  - local: node_modules/.bin/protoc-gen-es
    out: src/gen
    include_imports: true
    opt:
      - target=ts
      - import_extension=js
  - local: [go, run, github.com/protobuf-orm/protoc-gen-orm-ts]
    out: src/gen
    strategy: all
    opt:
      - import_extension=js
```

All plugins of one invocation read the inputs as they were when it started, so
contracts that were just written are read by the next: run `buf generate` twice,
or write the contracts by a template of their own. Without its contract an
entity that asks for verbs has no `ref`, `select` or `service`, and the plugin
says so on its standard error.

protoc-gen-es of v2 is needed. No `go_package` is.

### Parameters

| Parameter | Default | Meaning |
| --- | --- | --- |
| `import_extension` | `js` | What the imports of generated modules end with: `js`, `ts` or `none`. Give protoc-gen-es the same; its own default is `none`. |
| `runtime` | `@protobuf-orm/runtime` | The module `EntityDesc` is imported from, as it is to be written. `import_extension` does not touch it. |
| `es_path` | `.` | The directory protoc-gen-es writes to, relative to the one this plugin writes to: `../es` for an `out` of `src/orm` beside `src/es`. |
| `contract_path` | that of `es_path` | The same for the contracts, where protoc-gen-es writes those elsewhere. |

### `strategy: all`

One run writes one file with every entity of the schema, so one run has to see
every entity. buf's default strategy runs a plugin once for each directory; each
of those runs would write an `entities.g.ts` of its own directory, and buf keeps
one of them and drops the rest.

What the plugin can see of that, it does not let pass:

- An edge to an entity that the run does not generate is **refused**. The same
  goes for an entity of a dependency: have it generated too, with
  `include_imports: true`.
- An entity that is imported for anything else and not generated is **warned
  of**.
- A run without an entity writes nothing, so it takes nobody's place.

It **cannot** see a directory that nothing in the run imports. If no import
leads from one directory to another, every run looks whole. buf then prints
`duplicate generated file name "entities.g.ts"` and still exits 0. Take that
line for an error, and set `strategy: all`.

### What is refused

- Two entities of one name, in two packages: both would be one export.
- A key, a version or an erased field that is the member of a oneof: a row of
  protobuf-es has no property for one.
- Whatever protobuf-orm refuses of a schema.

### Development

```sh
go test ./...
go test . -update   # writes testdata/*/entities.g.ts
```

The names protoc-gen-es gives things are its rules, mirrored in `internal/es`.

## The runtime

<!-- TODO: the documentation of @protobuf-orm/runtime goes here. -->

To be written.

## License

Apache 2.0. See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.
