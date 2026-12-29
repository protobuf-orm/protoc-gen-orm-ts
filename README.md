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
or write the contracts by a template of their own, as this repository does for its
tests (`buf.gen.contracts.yaml`, then `buf.gen.yaml`). Without its contract an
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

`@protobuf-orm/runtime` has no code for any one entity. A protobuf-es descriptor
says what fields a message has. It does not say which of them is the key, which
is the version, or which are edges, and that is what the declarations in
`entities.g.ts` are for.

```
entities.g.ts + *_pb.ts ── @protobuf-orm/runtime ──> refs, patches, a local store, queries
```

| Import | What it has |
| --- | --- |
| `@protobuf-orm/runtime` | The contract: the key of a row, its refs, its patches. Pure functions. |
| `@protobuf-orm/runtime/store` | The store: one copy of each row, in memory, for one caller. |
| `@protobuf-orm/runtime/store/idb` | The mirror of a store on IndexedDB. |
| `@protobuf-orm/runtime/faults` | What a failed call means: when to try again, whether it was judged. `/query` has them too, with the engine. Needs `@connectrpc/connect`. |
| `@protobuf-orm/runtime/query` | Reads that keep themselves up to date, and writes that wait for a network. Needs `@connectrpc/connect`. |
| `@protobuf-orm/runtime/react` | The hooks. Needs `react`. |

Each stands on the ones above it and not on the ones below. With the store alone,
requests are made with a client of your own.

### Install

It is not on npm, and will not be while its API is still moving. The
`@protobuf-orm/runtime` that npm does have, `0.0.1`, is the package of
[`protoc-gen-orm-ts-dexie`](https://github.com/protobuf-orm/protoc-gen-orm-ts-dexie),
an earlier design that is archived: `npm install @protobuf-orm/runtime` gets that
one, which has none of what is described here. Install this one from this
repository, at a commit:

```sh
npm install 'github:protobuf-orm/protoc-gen-orm-ts#<commit>' @bufbuild/protobuf
npm install @connectrpc/connect react   # for `/query`, and for `/react`
```

npm builds it as it installs. That needs neither Go nor buf.

npm 12 takes nothing from git unless it is told to, and refuses the above with
`EALLOWGIT`. Give the command `--allow-git=root`, or write `allow-git=root` in the
project's `.npmrc`, which `npm ci` reads as well. `root` allows what the project's
own `package.json` names and nothing that a dependency of it does.

Take the plugin at the same commit, `go get github.com/protobuf-orm/protoc-gen-orm-ts@<commit>`:
the declarations it writes are in the shape that commit's package reads, and
until there is a release nothing but the two commits says which goes with which.

A framework over the package that is itself published can carry it inside its own
package (`bundleDependencies`) and export it again under a path of its own, which
the declarations then import from (`runtime=`, above). Whoever installs the
framework takes nothing from git and has one copy.

An app that has the package, or a framework over it, as a linked directory and not
an install needs `resolve: { dedupe: ['react', 'react-dom', '@protobuf-orm/runtime'] }`
in its Vite or Vitest config, or the hooks may meet a second `react` or a second copy
of the package and not see the `Provider`. Under Vitest it needs
`server: { deps: { inline: ['@protobuf-orm/runtime'] } }` under `test` too: Vitest
leaves what is in a `node_modules` to Node, which looks for `react` from where the
package's files are and dedupes nothing.

### The contract

The examples are over the schema in [`proto/fixture`](proto/fixture), and are run
by [`src/fixture/readme.test.ts`](src/fixture/readme.test.ts) and
[`readme.react.test.tsx`](src/fixture/readme.react.test.tsx). They share this:

```ts
import { create } from '@bufbuild/protobuf'
import { timestampFromDate } from '@bufbuild/protobuf/wkt'
import { entityMap, keyOf, patchOf, picks, refOf, uuid } from '@protobuf-orm/runtime'
import { digest, Store } from '@protobuf-orm/runtime/store'
import { deleteOtherDisks, openDisk } from '@protobuf-orm/runtime/store/idb'

import { entities, Item } from './gen/entities.g.js'
import { ItemSchema, type Item as ItemMessage } from './gen/fixture/fixture_pb.js'
import { ItemPatchRequestSchema, ItemSelectSchema } from './gen/fixture/fixture_svc.g_pb.js'

const id = uuid.bytes('6f1c1f0e-3f52-4a57-9d0b-0c1f3c1b7a11')!
const item = create(ItemSchema, {
	id,
	name: 'saw',
	keeper: 'ann',
	dateUpdated: timestampFromDate(new Date('2026-01-01T00:00:00Z')),
})
```

A row is named, compared and patched from its declaration:

```ts
const key = keyOf(Item, item) // '6f1c1f0e3f524a579d0b0c1f3c1b7a11'
const ref = refOf(Item, item) // an ItemRef: { key: { case: 'id', value: id } }
const same = picks(Item, ref, item, entityMap(entities)) // true

// An ItemPatchRequest: the ref, the new name, `binNull`, and the version `item`
// holds, so that the server refuses it if the row has moved since.
const patch = patchOf(Item, ItemPatchRequestSchema, item, { name: 'hand saw' }, { clear: ['bin'] })
```

`refOf` takes a key as well as a row, and `refsOf` answers every ref a row has:
by its key, its unique fields and its unique indexes. With `force: true`, `patchOf`
writes whatever version the row is at.

### The store

A store holds rows and not replies: a neighbour nested in a reply becomes a row of
its own, and of two answers about one row the later version is kept. Reading it is
synchronous. `identity` says whose rows these are; `token` here is a string that
differs between callers, such as their credential, and only its digest is kept.

```ts
const store = Store.open(entities, { name: 'workshop', identity: await digest(token) })
const stop = store.subscribe([store.rowKey(Item.typeName, id)], () => console.log('the item changed'))

// The reply to a request with no select is the whole row.
store.put(Item.typeName, item)

// The reply to one with a select is written as what was asked for.
const select = create(ItemSelectSchema, { name: true, dateUpdated: true })
const reply = create(ItemSchema, { id, name: 'hand saw', dateUpdated: timestampFromDate(new Date()) })
store.answer(Item.typeName, { schema: ItemSelectSchema, select }, reply)

const held = store.get<ItemMessage>(Item.typeName, id)
held?.name // 'hand saw'
held?.keeper // 'ann', which the select did not ask for

stop()
```

Select the version whenever an entity has one. Without it an answer cannot be
ordered against the row that is held.

### The mirror

With a `disk`, the rows are copied to IndexedDB, and a reloaded page starts with
them. `prefix` is what the names of the databases begin with, `orm` when it is left
out. This one is `acme/workshop:<identity>`.

```ts
const at = { name: 'workshop', identity: await digest(token), prefix: 'acme' }
const store = Store.open(entities, { ...at, disk: await openDisk(entities, at) })
await store.hydrate() // the rows the last page held
void deleteOtherDisks(at) // what other callers left in this browser

store.put(Item.typeName, item) // written to the mirror behind this call
await store.close() // once the mirror has it; `store.forget()` first, to sign out
```

A row last written over a week ago is dropped, and so is every row when the schema
changes; `openDisk` takes another `keep`.

### Queries

A query is a method and a request. What it is answered with goes into the store,
and the answer is read back from there, so a row that changes for any reason
changes in every answer that has it.

```ts
import { Queries } from '@protobuf-orm/runtime/query'

import { CatalogService } from './gen/fixture/catalog_pb.js'
import { ItemService } from './gen/fixture/fixture_svc.g_pb.js'
```

`transport` is a transport of Connect, such as `createConnectTransport({ baseUrl })`.
`List` is not a verb of the contract: the fixture declares its own, and it is known
for a list by having `repeated Item` in its answer.

```ts
const queries = new Queries(store, transport)

// One entry for one question, however many ask it, drawn for as long as anybody subscribes.
const list = () => queries.get(CatalogService.method.list, {})
const stop = queries.subscribe(list().key, () => console.log(list().state, list().data?.items))

// The answer is put in the store, and the lists of items are read again.
await queries.call(ItemService.method.patch, { ref: { key: { case: 'id', value: id } }, name: 'hand saw', dateUpdatedForce: true })

// Kept, on disk where the store has a mirror, and sent once there is a network.
await queries.send(ItemService.method.add, { id: other, name: 'plane', shelf })
queries.writes() // each is 'waiting', or 'refused' with the error
```

`stop()` ends the subscription. The answer is kept for whoever asks next.

A write that is kept may be sent twice, since an answer can be lost. An `Add` that
names its key is safe: refused with `AlreadyExists`, it is looked up by that key. A
key that is not `bytes` may be another caller's row, so that row also has to say
what the write said, or the write stays refused.

What a server or a framework has of its own is given in the options. All of them
may be left out. What a kept write remembers is the type parameter of its store,
here `Store.open<string>(...)`.

| Option | What it is for | Left out |
| --- | --- | --- |
| `context` | The headers of each call, and what a kept write remembers of its caller. | no headers |
| `live` | A stream of changes that keeps a query current. | a query is as current as its last read; `subscribe` takes `{ every }` to poll |
| `faults` | What an error means: ask again, sign in, give up. | gRPC's codes, and `google.rpc.RetryInfo` |
| `keepable` | Throws for a write that must not be left on a disk. | any may be |
| `queue` | A queue that several stores share. | the store's own |
| `services` | Services of no entity, whose kept writes are to be read back after a reload. | the entities' |

```ts
const queries = new Queries(store, transport, {
	context: {
		// What a caller may say of a write, and what is kept of it.
		meta: (said: { note: string } | undefined) => said?.note,
		headers: (call) => (call.kind === 'write' && call.meta !== undefined ? { 'x-note': call.meta } : {}),
	},
	live: {
		// A list is watched by whatever this server has for it. A change is the whole row, or none for one that is gone.
		source: ({ method }) =>
			method !== CatalogService.method.list ? undefined : {
				async *open({ signal, onOpen }) {
					for await (const row of changes(signal, onOpen)) yield [{ typeName: Item.typeName, key: row.id, value: row }]
				},
			},
	},
})
```

A write then says so beside its request, by `call`, `send` or `useCall`:

```ts
await queries.call(ItemService.method.erase, { key: { case: 'id', value: id } }, { note: 'broken' })
```

### React

```tsx
import { Provider, useCall, useQuery } from '@protobuf-orm/runtime/react'

function Items() {
	const { state, data } = useQuery(CatalogService.method.list, {})
	const add = useCall(ItemService.method.add)

	return (
		<>
			<ul>{data?.items.map((v) => <li key={keyOf(Item, v)}>{v.name}</li>) ?? state}</ul>
			<button onClick={() => add.call({ name: 'plane', shelf })}>{add.state === 'pending' ? 'Adding' : 'Add'}</button>
		</>
	)
}

const page = (
	<Provider app={{ store, queries }}>
		<Items />
	</Provider>
)
```

The list grows without being told to. `useRow` reads one row by its key, `useWrites`
is what is waiting to be sent, and `useApp` is the store and the queries.

A framework that has a class of its own, `class MyQueries extends Queries`, offers
the same hooks typed for it, and shares the `Provider` with this package:

```tsx
import { hooksOf, type App } from '@protobuf-orm/runtime/react'

interface MyApp extends App<MyQueries> {}
const { useApp, useCall, useWrites } = hooksOf<MyApp>()
```

It may have a store of its own class too, over declarations that say more than
`EntityDesc`: `class MyStore extends Store<MyMeta, MyDesc>`. `MyStore.open` then makes
a `MyStore`, whose `entities` and `desc()` answer a `MyDesc`, and `useApp().store` is one
with `App<MyQueries, MyStore>`.

### Development

```sh
npm ci
npm run check
npm test
npm run gen   # needs Go and buf
```

`npm run gen` writes the contracts of the fixture (`buf.gen.contracts.yaml`), then
its TypeScript with this repository's own plugin (`buf.gen.yaml`), and the one
message of `google.rpc` the runtime ships (`buf.gen.rpc.yaml`). The outputs are
committed, and CI refuses a difference.

## License

Apache 2.0. See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.
