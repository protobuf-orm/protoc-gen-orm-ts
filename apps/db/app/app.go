package app

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/protobuf-orm/protobuf-orm/graph"
	"github.com/protobuf-orm/protobuf-orm/ormpb"
	"github.com/protobuf-orm/protoc-gen-orm-ts/internal/build"
	"google.golang.org/protobuf/compiler/protogen"
)

type App struct {
	build.App
}

func New(output string) (*App, error) {
	return &App{}, nil
}

func (a *App) Run(ctx context.Context, p *protogen.Plugin, frame *build.Frame) error {
	// The file of an entity, and its member of `DbClient`, are its name in
	// lower case, so two names that differ by case alone come to one.
	by := map[string]*build.EntityInfo{}
	for _, info := range frame.Entities {
		if info.Service == nil {
			continue
		}
		if other, ok := by[info.Name()]; ok {
			return fmt.Errorf("%s: its table is written to %s.db.g.ts, as that of %s is: name one of them otherwise",
				info.Def.FullName(), info.Name(), other.Def.FullName())
		}
		by[info.Name()] = info
	}

	{
		gf := a.NewGeneratedFile(p, frame, "db.g.ts")
		if err := a.xDb(gf, frame); err != nil {
			return err
		}
	}
	for _, info := range frame.Entities {
		if info.Service == nil {
			continue
		}

		gf := a.NewGeneratedFile(p, frame, info.Name()+".db.g.ts")
		if err := a.xDefDb(gf, frame, info); err != nil {
			return err
		}
	}

	return nil
}

func (a *App) xDb(f *protogen.GeneratedFile, frame *build.Frame) error {
	infos := []*build.EntityInfo{}
	for _, def := range frame.Entities {
		if def.Service == nil {
			continue
		}
		infos = append(infos, def)
	}
	if len(infos) == 0 {
		f.Skip()
		return nil
	}

	for _, info := range infos {
		x_name := moduleName(info)
		f.P(`import * as `, x_name, ` from "./`, info.Name()+".db.g.ts", `";`)
	}
	f.P(``)
	f.P(`export type Db = `)
	for _, info := range infos {
		x_name := moduleName(info)
		f.P(`	& `, x_name+".Db")
	}
	f.P(``)
	f.P(`export interface DbClient {`)
	for _, info := range infos {
		x_name := moduleName(info)
		f.P(`	readonly `, info.Name(), `: `, x_name+".TableService")
	}
	f.P(`}`)
	f.P(``)

	f.P(`export const DbService = {`)
	for _, info := range infos {
		x_name := moduleName(info)
		f.P(`	[`, x_name+".TableName", `]: `, x_name+".TableService", `,`)
	}
	f.P(`}`)
	f.P(``)

	f.P(`export function schemas(){`)
	f.P(`	return {`)
	for _, info := range infos {
		x_name := moduleName(info)
		f.P(`		[`, x_name+".TableName", `]: `, x_name+".Schema", `,`)
	}
	f.P(`	} as const`)
	f.P(`}`)
	return nil
}

// An entity is called by its own name in what is written about it, and that may
// be one the file has a use for already: `Db` is what every file here exports,
// and `Key` what every table imports. The entity is then called with a `$` in
// that file, as protobuf-es calls what it cannot call by its name; no name of a
// `.proto` has one, so it meets nothing. It is only what the file calls it, and
// nobody who imports the file sees it.

// moduleName is what `db.g.ts` calls the module of an entity.
func moduleName(info *build.EntityInfo) string {
	v := info.Def.Name()
	switch v {
	// What it exports.
	case "Db", "DbClient", "DbService":
		return v + "$"
	}
	return v
}

// typeName is what the module of an entity calls the entity's type.
func typeName(info *build.EntityInfo) string {
	v := build.TypeName(info.Def.Name())
	switch v {
	case
		// What it exports, and `Desc`, which it declares.
		"Db", "Desc", "Schema", "TableName", "TableService",
		// What it imports.
		"MessageInitShape", "Code", "DbOf", "EntityOf", "Key", "ValueOf", "TableBase",
		// What it uses of the language's own.
		"Promise":
		return v + "$"
	}
	return v
}

// importOf imports `name` as `as`.
func importOf(name string, as string) string {
	if name == as {
		return name
	}
	return name + " as " + as
}

func (a *App) xDexieSchemaString(f *protogen.GeneratedFile, info *build.EntityInfo) (string, error) {
	sb := strings.Builder{}
	sb.WriteString("&" + build.PropName(info.Def.Key().Name()))

	for k := range info.Def.Keys() {
		if k == info.Def.Key() {
			continue
		}

		sb.WriteString(",")
		switch k := k.(type) {
		case graph.Field:
			sb.WriteString("&" + build.PropName(k.Name()))

		case graph.Index:
			names := []string{}
			for p := range k.Props() {
				name := ""
				switch p := p.(type) {
				case graph.Field:
					name = build.PropName(p.Name())
				case graph.Edge:
					name = edgeKeyPath(p)
				}
				names = append(names, name)
			}

			// An index of Dexie covers every row there is, so one that is to let
			// go of the erased ones cannot be unique in it: the name of a row that
			// is gone would never be free again. It is declared to be looked up
			// by, and its uniqueness is the server's to keep.
			if !k.ExcludesErased() {
				sb.WriteString("&")
			}
			sb.WriteString("[")
			sb.WriteString(strings.Join(names, "+"))
			sb.WriteString("]")

		case graph.Edge:
			sb.WriteString("&" + edgeKeyPath(k))

		default:
			return "", errUnknownKey(info, k)
		}
	}
	return sb.String(), nil
}

func (a *App) xDefDb(f *protogen.GeneratedFile, frame *build.Frame, info *build.EntityInfo) error {
	x_key := info.Def.Key()
	x_key_name := build.PropName(x_key.Name())
	x_key_t := x_key.Type()
	x_name := info.Def.Name()
	x_type := typeName(info)
	x_schema := x_name + "Schema"

	schema, err := a.xDexieSchemaString(f, info)
	if err != nil {
		return err
	}

	_keyer := func(v string) string {
		return keyer(x_key_t, v)
	}

	f.P(`import { create, type MessageInitShape } from "@bufbuild/protobuf";`)
	f.P(`import { Code } from "@connectrpc/connect";`)
	f.P(`import type { DbOf, EntityOf, Key, ValueOf } from "@protobuf-orm/runtime";`)
	f.P(`import { TableBase, uuid } from "@protobuf-orm/runtime";`)
	f.P(``)

	f.P(`import type { `, x_name+`ServiceClient`, ` } from "./client.g"`)
	f.P(`import { type `, importOf(build.TypeName(x_name), x_type), `, `, x_name+`Schema`, ` } from "`, frame.Import(info.Path), `"`)
	f.P(`import type { `, x_name+`GetRequestSchema } from "`, frame.Import(info.Service.Path), `"`)
	f.P(``)

	f.P(`type Desc = typeof `, x_schema)
	f.P(`export type Db = DbOf<Desc>`)
	f.P(``)

	f.P(`export const TableName = "`, info.Def.FullName(), `";`)
	f.P(`export const Schema = "`, schema, `" as const;`)
	f.P(``)

	f.P(`export class TableService extends TableBase<Desc> implements Partial<`, x_name+"ServiceClient", `> {`)
	f.P(`	constructor(db: Db) {`)
	f.P(`		super(db, `, x_schema, `);`)
	f.P(`	}`)
	f.P(``)

	//#region _dehydrate
	f.P(`	_dehydrate(v: `, x_type, `): [Key, any] {`)
	f.P(`		const w = v as unknown as any`)
	switch x_key_t {
	case ormpb.Type_TYPE_UUID:
		f.P(`		const k = uuid.u8_str(`, "v."+x_key_name, `)`)
		f.P(`		if(k === undefined) throw this._err("invalid key", Code.InvalidArgument)`)
	default:
		f.P(`		const k = `, "v."+x_key_name)
	}
	f.P(`		`, "w."+x_key_name, ` = k`)
	for _, p := range storedUuids(info.Def) {
		if p == graph.Prop(x_key) {
			// Written above, where it is also the key of the row.
			continue
		}

		name := build.PropName(p.Name())
		switch p := p.(type) {
		case graph.Field:
			f.P(`		`, "w."+name, ` = uuid.u8_str(`, "v."+name, `)`)
		case graph.Edge:
			// An edge that is not set has no key to convert, and nothing to
			// write one into.
			path := edgeKeyPath(p)
			f.P(`		if(`, "v."+name, `) `, "w."+path, ` = uuid.u8_str(`, "v."+path, `)`)
		}
	}
	f.P(`		return [k, v]`)
	f.P(`	}`)
	f.P(``)
	//#endregion

	//#region _hydrate
	f.P(`	_hydrate(v: any): `, x_type, ` {`)
	for _, p := range storedUuids(info.Def) {
		name := build.PropName(p.Name())
		switch p := p.(type) {
		case graph.Field:
			f.P(`		`, "v."+name, ` = uuid.str_u8(`, "v."+name, `)`)
		case graph.Edge:
			path := edgeKeyPath(p)
			f.P(`		if(`, "v."+name, `) `, "v."+path, ` = uuid.str_u8(`, "v."+path, `)`)
		}
	}
	f.P(`		return create(this._schema, v)`)
	f.P(`	}`)
	f.P(``)
	//#endregion

	//#region versioned
	if ver := info.Def.GetVersionField(); ver != nil {
		v_name := ver.Name()
		va := "a." + build.PropName(v_name)
		vb := "b." + build.PropName(v_name)
		f.P(`	_versioned(): boolean {`)
		f.P(`		return true`)
		f.P(`	}`)
		f.P(``)
		f.P(`	_compare(a: ValueOf<Desc> | EntityOf<Desc>, b: ValueOf<Desc> | EntityOf<Desc>): number {`)
		f.P(`		if(`, va, ` === undefined) return 1`)
		f.P(`		if(`, vb, ` === undefined) return -1`)
		f.P(`		const d = `, va+".seconds", ` - `, vb+".seconds")
		f.P(`		if(d > 0) return 1`)
		f.P(`		if(d < 0) return -1`)
		f.P(`		return `, va+".nanos", ` - `, vb+".nanos")
		f.P(`	}`)
		f.P(``)
	}
	//#endregion

	//#region get
	f.P(`	get(req: MessageInitShape<typeof `, x_name+"GetRequestSchema", `>): Promise<`, x_type, `> {`)
	f.P(`		if(req.ref?.key === undefined) return Promise.reject(this._err("key undefined", Code.InvalidArgument));`)
	f.P(`		const { key } = req.ref;`)
	f.P(`		switch(key.case) {`)
	{
		f.P(`			case "`, x_key_name, `": {`)
		f.P(`				const k = `, _keyer(`key.value`), `;`)
		f.P(`				if(k === undefined) return Promise.reject(this._err("invalid key", Code.InvalidArgument));`)
		f.P(`				return this._query(t => t.get(k));`)
		f.P(`			}`)
		f.P(``)
	}
	for k := range info.Def.Keys() {
		if k == x_key {
			continue
		}
		if _, ok := k.(graph.Edge); ok {
			// The reference has a member for each field and each index that is
			// a key, and none for an edge, so there is no case to answer: a
			// row is looked up by one through an index the edge is a part of.
			continue
		}

		name := build.PropName(k.Name())
		f.P(`			case "`, name, `": {`)
		switch k := k.(type) {
		case graph.Field:
			f.P(`				const k = `, keyer(k.Type(), `key.value`))
			if k.Type() == ormpb.Type_TYPE_UUID {
				f.P(`				if(k === undefined) return Promise.reject(this._err("invalid key", Code.InvalidArgument));`)
			}
			f.P(`				const q = { `, name, `: k }`)
			f.P(`				return this._query(t => t.where(q).first());`)

		case graph.Index:
			f.P(`				const v = key.value;`)
			for p := range k.Props() {
				name := build.PropName(p.Name())
				switch p := p.(type) {
				case graph.Edge:
					f.P(`				if(v.`, name+"?.key?.case", ` !== "`, build.PropName(p.Target().Key().Name()), `"){`)
					f.P(`					return Promise.reject(this._err("composite query with non-keyed field not supported", Code.Unimplemented))`)
					f.P(`				}`)
				}
			}

			// The parts of it that are undefined if they are not a UUID, which
			// Dexie would throw for as a value it cannot look up.
			uuids := []string{}
			f.P(`				const q = {`)
			for p := range k.Props() {
				name := build.PropName(p.Name())
				switch p := p.(type) {
				case graph.Field:
					if p.Type() == ormpb.Type_TYPE_UUID {
						uuids = append(uuids, name)
					}
					f.P(`					'`, name, `': `, keyer(p.Type(), "v."+name), `,`)
				case graph.Edge:
					y_key := p.Target().Key()
					y_path := edgeKeyPath(p)
					y_v := "v." + name + "?.key?.value"
					switch y_key.Type() {
					case ormpb.Type_TYPE_UUID:
						y_v = fmt.Sprintf("uuid.u8_str(%s)", y_v)
						uuids = append(uuids, y_path)
					}
					f.P(`					'`, y_path, `': `, y_v, `,`)
				}
			}
			f.P(`				}`)
			for _, name := range uuids {
				f.P(`				if(q['`, name, `'] === undefined) return Promise.reject(this._err("invalid key", Code.InvalidArgument));`)
			}
			f.P(`				return this._query(t => t.where(q).first());`)

		default:
			return errUnknownKey(info, k)
		}
		f.P(`			}`)
		f.P(``)
	}
	f.P(`			default:`)
	f.P("				return Promise.reject(this._err(`unknown key: ${key.case}`, Code.InvalidArgument));")
	f.P(`		}`)
	f.P(`	}`)
	f.P(`}`)
	//#endregion

	return nil
}

// errUnknownKey is the failure of this plugin, rather than of a schema: the
// graph has a kind of key that nothing here was written for.
func errUnknownKey(info *build.EntityInfo, k graph.Elem) error {
	return fmt.Errorf("%s: it has a key that is a %T, which is not a field, an edge or an index: this plugin does not know how to write it", info.Def.FullName(), k)
}

func keyer(t ormpb.Type, v string) string {
	switch t {
	case ormpb.Type_TYPE_UUID:
		return fmt.Sprintf("uuid.u8_str(%s)", v)
	}

	return v
}

// edgeKeyPath is the path, from the entity that has the edge, to the key of
// the entity it names.
func edgeKeyPath(e graph.Edge) string {
	return build.PropName(e.Name()) + "." + build.PropName(e.Target().Key().Name())
}

// storedUuids are the props whose UUID is stored as a string, since it is one
// that a row is looked up by: the fields that are a key or a part of one, and
// the edges that are a part of one, whose UUID is the key of their target.
//
// Each is there once, however many keys it is in. A conversion is made in
// place, so one made again is made of what is converted already, and `u8_str`
// does not refuse a string: it takes sixteen characters of it for the bytes.
func storedUuids(e graph.Entity) []graph.Prop {
	vs := []graph.Prop{}
	add := func(p graph.Prop, key graph.Field) {
		if key.Type() == ormpb.Type_TYPE_UUID && !slices.Contains(vs, p) {
			vs = append(vs, p)
		}
	}
	for k := range e.Keys() {
		switch k := k.(type) {
		case graph.Field:
			add(k, k)
		case graph.Index:
			for p := range k.Props() {
				switch p := p.(type) {
				case graph.Field:
					add(p, p)
				case graph.Edge:
					add(p, p.Target().Key())
				}
			}
		}
	}
	return vs
}
