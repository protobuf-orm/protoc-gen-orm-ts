package app

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/protobuf-orm/protobuf-orm/graph"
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
	consts, err := constNames(frame.Services)
	if err != nil {
		return err
	}

	gf := a.NewGeneratedFile(p, frame, "client.g.ts")
	gf.P(`import type { Client as C } from "@connectrpc/connect";`)
	gf.P(`import type { QueryDescOf } from "@protobuf-orm/runtime";`)
	gf.P(``)

	for _, info := range frame.Services {
		filename := filepath.Base(info.Path)
		svc_name := info.Def.Desc.Name()
		gf.P(`import { `, svc_name, ` } from "./`, filename, `";`)
	}
	gf.P(``)
	for _, info := range frame.Services {
		svc_name := info.Def.Desc.Name()
		gf.P(`export type `, svc_name, `Client = C<typeof `, svc_name, `>`)
	}
	gf.P(``)
	gf.P(`export interface ServiceClient {`)
	for _, info := range frame.Services {
		svc_name := info.Def.Desc.Name()
		name, _ := strings.CutSuffix(string(svc_name), "Service")
		gf.P(`	readonly `, camel(name), `: `, svc_name, `Client;`)
	}
	gf.P(`}`)
	gf.P(``)
	for _, info := range frame.Services {
		svc_name := info.Def.Desc.Name()
		gf.P(`export const `, consts[info], `= `, svc_name, `.method;`)
	}
	gf.P(``)
	gf.P(`export const queries = {`)
	for _, info := range frame.Services {
		if info.Entity == nil {
			continue
		}

		svc_name := info.Def.Desc.Name()
		gf.P(`	["`, string(info.Def.Desc.ParentFile().Package())+"."+string(svc_name), `"]: {`)
		key := info.Entity.Def.Key()
		gf.P(`		pick: v => ({key:{`, genPick(build.PropName(key.Name())), `}}),`)
		gf.P(`		refs: v => [`)
		for k := range info.Entity.Def.Keys() {
			k_name := build.PropName(k.Name())
			switch k := k.(type) {
			case graph.Field:
				gf.P(`			{key:{`, genPick(k_name), `}},`)
			case graph.Index:
				gf.P(`			{key:{`)
				gf.P(`				case: "`, k_name, `",`)
				gf.P(`				value: {`)
				for p := range k.Props() {
					// proto-es emits TS message fields in lowerCamel,
					// e.g. `device_id` -> `deviceId`. Use PropName so the ref
					// value matches the generated message type (not the snake_case
					// proto field name).
					name := build.PropName(p.Name())
					v_path := "v." + name
					switch p := p.(type) {
					case graph.Field:
						gf.P(`					`, name, `: `, v_path, `,`)
					case graph.Edge:
						targetKey := p.Target().Key()
						gf.P(`					`, name, `: `, v_path, ` && {key:{`, genPickWithIdent(build.PropName(targetKey.Name()), v_path), `}},`)
					}
				}
				gf.P(`				}`)
				gf.P(`			}},`)
			}
		}
		gf.P(`		],`)
		gf.P(`		rpc: {`)
		for _, method := range info.Def.Methods {
			method_name := string(method.Desc.Name())
			gf.P(`			`, camel(method_name), `: {`)
			gf.P(`				desc: `, consts[info]+"."+camel(method_name), `,`)
			gf.P(`				extract: v => `, genExtractor(info.Entity, method))
			gf.P(`			},`)
		}
		gf.P(`		}`)
		gf.P(`	} satisfies QueryDescOf<typeof `, svc_name, `>,`)
	}
	gf.P(`}`)
	gf.P(``)
	return nil
}

// constNames are the names of the constants `client.g.ts` has for the methods
// of each service.
//
// A service is called as it is named, less its suffix and in lowerCamel, and
// that may be a name the file cannot give it: a word of the language (`class`),
// or one the file has already, which is `queries` and the services it imports.
// It has a `$` after it then, which is what protobuf-es does with a name that
// is taken, and which no name of a `.proto` can have. A caller finds it by the
// name it knows, and the file is not refused for an entity that is named well.
//
// Two services that are called the same are refused, since either may be the
// one a caller means, and `ServiceClient` would have one member for both.
func constNames(services []*build.ServiceInfo) (map[*build.ServiceInfo]string, error) {
	taken := map[string]bool{"queries": true}
	for _, info := range services {
		taken[string(info.Def.Desc.Name())] = true
	}

	names := map[*build.ServiceInfo]string{}
	by := map[string]*build.ServiceInfo{}
	for _, info := range services {
		name, _ := strings.CutSuffix(string(info.Def.Desc.Name()), "Service")
		name = camel(name)
		if other, ok := by[name]; ok {
			return nil, fmt.Errorf("%s: the client calls it %q, as it does %s: name one of them otherwise",
				info.Def.Desc.FullName(), name, other.Def.Desc.FullName())
		}
		by[name] = info

		if build.IsReserved(name) || taken[name] {
			name += "$"
		}
		names[info] = name
	}
	return names, nil
}

// Very naive implementation.
// It works though since the name of the entity is PascalCase.
func camel(v string) string {
	return strings.ToLower(v[:1]) + v[1:]
}

func genPick(name string) string {
	return genPickWithIdent(name, "v")
}

// name is the TS property name (lowerCamel, see build.PropName) accessed on v.
// It is also the discriminated-union "case" string, since protobuf-es names a
// member of a oneof as it does a property.
func genPickWithIdent(name string, v string) string {
	return fmt.Sprintf("case: %q, value: %s.%s", name, v, name)
}

func genExtractor(entity *build.EntityInfo, m *protogen.Method) string {
	entity_desc := entity.Def.Descriptor()
	if m.Output.Desc == entity_desc {
		return "v"
	}
	for i := 0; i < m.Output.Desc.Fields().Len(); i++ {
		field := m.Output.Desc.Fields().Get(i)
		if field.Message() != entity_desc {
			continue
		}

		return "v." + build.PropName(string(field.Name()))
	}
	return "undefined"
}
