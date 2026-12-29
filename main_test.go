package main

import (
	"bytes"
	"context"
	"flag"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/bufbuild/protocompile"
	"github.com/protobuf-orm/protobuf-orm/graph"
	"github.com/protobuf-orm/protobuf-orm/graph/gogen"
	_ "github.com/protobuf-orm/protobuf-orm/ormpb"
	"github.com/protobuf-orm/protoc-gen-orm-service/app"
	"google.golang.org/protobuf/compiler/protogen"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"
	"google.golang.org/protobuf/types/descriptorpb"
	"google.golang.org/protobuf/types/pluginpb"
)

var update = flag.Bool("update", false, "write the golden files")

// schema is a set of `.proto` sources, by path.
type schema map[string]string

func read(t *testing.T, name string) schema {
	t.Helper()
	s := schema{}
	root := os.DirFS(filepath.Join("testdata", name, "proto"))
	if err := fs.WalkDir(root, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := fs.ReadFile(root, p)
		s[p] = string(b)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return s
}

// request compiles the schema as buf does, and asks for the files `generate`
// says; the rest of what they import is handed over beside them. What the
// schema imports and does not have, `orm.proto` first, is of the libraries
// this is built with.
func request(t *testing.T, s schema, parameter string, generate func(path string) bool) *pluginpb.CodeGeneratorRequest {
	t.Helper()
	c := protocompile.Compiler{
		Resolver: protocompile.CompositeResolver{
			&protocompile.SourceResolver{Accessor: protocompile.SourceAccessorFromMap(s)},
			protocompile.ResolverFunc(func(p string) (protocompile.SearchResult, error) {
				fd, err := protoregistry.GlobalFiles.FindFileByPath(p)
				if err != nil {
					return protocompile.SearchResult{}, err
				}
				return protocompile.SearchResult{Desc: fd}, nil
			}),
		},
	}

	req := &pluginpb.CodeGeneratorRequest{Parameter: proto.String(parameter)}
	for p := range s {
		if generate(p) {
			req.FileToGenerate = append(req.FileToGenerate, p)
		}
	}
	slices.Sort(req.FileToGenerate)
	fds, err := c.Compile(context.Background(), req.FileToGenerate...)
	if err != nil {
		t.Fatal(err)
	}

	seen := map[string]bool{}
	var add func(fd protoreflect.FileDescriptor)
	add = func(fd protoreflect.FileDescriptor) {
		if seen[fd.Path()] {
			return
		}
		seen[fd.Path()] = true
		for i := range fd.Imports().Len() {
			add(fd.Imports().Get(i).FileDescriptor)
		}
		req.ProtoFile = append(req.ProtoFile, protodesc.ToFileDescriptorProto(fd))
	}
	for _, fd := range fds {
		add(fd)
	}

	// Over the wire, as the plugin gets it: the compiler's options are not the
	// generated types.
	b, err := proto.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	v := &pluginpb.CodeGeneratorRequest{}
	if err := proto.Unmarshal(b, v); err != nil {
		t.Fatal(err)
	}
	return v
}

func every(string) bool { return true }

func in(dir string) func(string) bool {
	return func(p string) bool { return path.Dir(p) == dir }
}

// withContracts is the schema and the contracts protoc-gen-orm-service writes
// for it, so that what is tested is what it writes and not a copy of that.
func withContracts(t *testing.T, s schema) schema {
	t.Helper()
	p, err := protogen.Options{}.New(request(t, s, "", every))
	if err != nil {
		t.Fatal(err)
	}
	g := graph.NewGraph()
	if err := gogen.ParseFiles(context.Background(), g, p.Files); err != nil {
		t.Fatal(err)
	}
	a, err := app.New()
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Run(context.Background(), p, g); err != nil {
		t.Fatal(err)
	}

	v := schema{}
	for p, src := range s {
		v[p] = src
	}
	for _, f := range p.Response().GetFile() {
		v[f.GetName()] = f.GetContent()
	}
	return v
}

// plugin runs the plugin over the wire, and answers what it wrote, the error
// it answered and what it warned of.
func plugin(t *testing.T, req *pluginpb.CodeGeneratorRequest) (content, fail, warned string) {
	t.Helper()
	b, err := proto.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	var out, warn bytes.Buffer
	if err := run(bytes.NewReader(b), &out, &warn); err != nil {
		t.Fatal(err)
	}
	res := &pluginpb.CodeGeneratorResponse{}
	if err := proto.Unmarshal(out.Bytes(), res); err != nil {
		t.Fatal(err)
	}
	switch fs := res.GetFile(); len(fs) {
	case 0:
	case 1:
		if fs[0].GetName() != "entities.g.ts" {
			t.Errorf("wrote %s", fs[0].GetName())
		}
		content = fs[0].GetContent()
	default:
		t.Errorf("wrote %d files", len(fs))
	}
	return content, res.GetError(), warn.String()
}

// write is [plugin] for a run that has nothing to say.
func write(t *testing.T, req *pluginpb.CodeGeneratorRequest) string {
	t.Helper()
	v, fail, warned := plugin(t, req)
	if fail != "" {
		t.Fatalf("refused: %s", fail)
	}
	if warned != "" {
		t.Errorf("warned: %s", warned)
	}
	return v
}

// has reports each of the lines that the content does not have.
func has(t *testing.T, content string, lines ...string) {
	t.Helper()
	for _, v := range lines {
		if !strings.Contains(content, v+"\n") {
			t.Errorf("no line %q in:\n%s", v, content)
		}
	}
}

// The golden files were put through tsc, beside what protoc-gen-es writes for
// the same schemas and contracts, and each name in them found in its
// descriptors.
func TestGolden(t *testing.T) {
	for _, name := range []string{"shop", "names"} {
		t.Run(name, func(t *testing.T) {
			req := request(t, withContracts(t, read(t, name)), "", every)
			got := write(t, req)

			golden := filepath.Join("testdata", name, output)
			if *update {
				if err := os.WriteFile(golden, []byte(got), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			want, err := os.ReadFile(golden)
			if err != nil {
				t.Fatal(err)
			}
			if got != string(want) {
				t.Errorf("not as %s, see `go test . -update`:\n%s", golden, got)
			}

			// The order files are given in is the caller's, and no reason for
			// the output to move.
			slices.Reverse(req.FileToGenerate)
			if write(t, req) != got {
				t.Error("the output depends on the order of the files")
			}
		})
	}
}

func TestImportExtension(t *testing.T) {
	s := withContracts(t, read(t, "shop"))
	golden := write(t, request(t, s, "", every))
	for value, ext := range map[string]string{"js": ".js", ".js": ".js", "ts": ".ts", ".ts": ".ts", "none": "", "": ""} {
		got := write(t, request(t, s, "import_extension="+value, every))
		if want := strings.ReplaceAll(golden, "_pb.js'", "_pb"+ext+"'"); got != want {
			t.Errorf("import_extension=%s:\n%s", value, got)
		}
	}
}

func TestPaths(t *testing.T) {
	s := withContracts(t, read(t, "shop"))
	for _, c := range []struct{ parameter, schema, contract string }{
		{"es_path=.", "./", "./"},
		{"es_path=gen/es", "./gen/es/", "./gen/es/"},
		{"es_path=./gen/", "./gen/", "./gen/"},
		{"es_path=../es", "../es/", "../es/"},
		{"es_path=../es,contract_path=../svc", "../es/", "../svc/"},
		{"contract_path=svc", "./", "./svc/"},
	} {
		has(t, write(t, request(t, s, c.parameter, every)),
			"import { ItemSchema } from '"+c.schema+"shop/v1/item_pb.js'",
			"import { ItemRefSchema, ItemSelectSchema, ItemService } from '"+c.contract+"shop/v1/item_svc.g_pb.js'",
		)
	}

	// The runtime is a module as it is written, whatever the extension is.
	has(t, write(t, request(t, s, "runtime=../src/index.js,import_extension=ts", every)),
		"import type { EntityDesc } from '../src/index.js'")
}

func TestParameterRefused(t *testing.T) {
	for parameter, want := range map[string]string{
		"import_extension=mjs": `import_extension: "mjs" is none of js, ts and none`,
		"runtime=":             "runtime: name the module",
		"es_path=":             "es_path:",
		"es_path=/gen":         `es_path: "/gen" is not a directory relative to the generated file`,
		"contract_path=/gen":   "contract_path:",
		"import_extention=js":  `unexpected plugin parameter "import_extention=js"`,
	} {
		_, fail, _ := plugin(t, &pluginpb.CodeGeneratorRequest{Parameter: proto.String(parameter)})
		if !strings.Contains(fail, want) {
			t.Errorf("%s: %q, want %q", parameter, fail, want)
		}
	}
}

const header = `edition = "2023"; import "orm.proto"; option go_package = "example.com/x"; `

const user = `message User { string id = 1 [(orm.field) = {key: true}]; option (orm.message) = {rpc: {get: {}}}; } `

// buf's default strategy is a run for each directory.
func TestPartialRun(t *testing.T) {
	s := withContracts(t, read(t, "shop"))

	t.Run("an edge out of the run is refused", func(t *testing.T) {
		content, fail, _ := plugin(t, request(t, s, "", in("shop/v1")))
		if content != "" {
			t.Error("wrote a file as well")
		}
		for _, want := range []string{
			"shop.v1.Item.made_by: the edge points at directory.v1.Maker, and this run does not generate directory/v1/maker.proto",
			"shop.v1.Item.to_string: ",
			"strategy: all",
			"include_imports: true",
		} {
			if !strings.Contains(fail, want) {
				t.Errorf("%q is not in: %s", want, fail)
			}
		}
	})

	t.Run("an entity imported for something else is warned of", func(t *testing.T) {
		s := schema{
			"a/user.proto": header + "package a; " + user + "enum Role { ROLE_UNSPECIFIED = 0; }",
			"b/pet.proto": header + `package b; import "a/user.proto";
				message Pet { string id = 1 [(orm.field) = {key: true}]; a.Role role = 2; option (orm.message) = {rpc: {}}; }`,
		}
		content, fail, warned := plugin(t, request(t, s, "", in("b")))
		if fail != "" || !strings.Contains(content, "typeName: 'b.Pet'") {
			t.Errorf("refused: %q, wrote:\n%s", fail, content)
		}
		if !strings.Contains(warned, "a.User (a/user.proto)") || !strings.Contains(warned, "strategy: all") {
			t.Errorf("warned: %q", warned)
		}
	})

	t.Run("a run with no entity writes nothing", func(t *testing.T) {
		s := schema{
			"a/user.proto": header + "package a; " + user,
			"b/feed.proto": header + `package b; import "a/user.proto"; message Feed { repeated a.User users = 1; }`,
		}
		if content := write(t, request(t, s, "", in("b"))); content != "" {
			t.Errorf("wrote:\n%s", content)
		}
	})
}

// A template may write the contracts and this in one invocation, and then the
// first run has none. Refusing it would keep them from ever being written.
func TestNoContractIsWarnedOf(t *testing.T) {
	content, fail, warned := plugin(t, request(t, read(t, "shop"), "", every))
	if fail != "" {
		t.Fatal(fail)
	}
	if strings.Contains(content, "service:") || strings.Contains(content, "ref:") {
		t.Errorf("a contract from nowhere:\n%s", content)
	}
	// Tally asks for no verb, so nothing is missing of it.
	if want := "directory.v1.Maker, shop.v1.Item, shop.v1.Shelf: verbs are asked for"; !strings.Contains(warned, want) {
		t.Errorf("warned: %q", warned)
	}
}

func TestRefused(t *testing.T) {
	for _, c := range []struct {
		name string
		s    schema
		want []string
	}{
		{
			"two entities of one name",
			schema{
				"a/user.proto": header + "package a; " + user,
				"b/user.proto": header + "package b; " + user,
			},
			[]string{"b.User: it would be exported as User, which a.User is already: name one of them otherwise"},
		},
		{
			"what names a row in a oneof",
			schema{"a.proto": header + `package a; import "google/protobuf/timestamp.proto"; message User {
				oneof one { string id = 1 [(orm.field) = {key: true}]; }
				oneof two { google.protobuf.Timestamp at = 2 [(orm.field) = {version: {}}]; }
				oneof three { google.protobuf.Timestamp gone = 3 [(orm.field) = {erased: {}}]; }
				option (orm.message) = {rpc: {}};
			}`},
			[]string{
				`a.User.id: it is the key of a.User and a member of the oneof "one"`,
				`a.User.at: it is the version of a.User`,
				`a.User.gone: it is the erased field of a.User`,
			},
		},
		{
			"what the graph refuses",
			schema{"a.proto": header + `package a; message User { string id = 1; option (orm.message) = {rpc: {}}; }`},
			[]string{"a.proto: a.User: no key is defined"},
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			content, fail, _ := plugin(t, request(t, c.s, "", every))
			if content != "" {
				t.Error("wrote a file as well")
			}
			for _, want := range c.want {
				if !strings.Contains(fail, want) {
					t.Errorf("%q is not in: %s", want, fail)
				}
			}
		})
	}
}

// There is no Go in the output, so a schema that no Go is written for is fine.
func TestNoGoPackage(t *testing.T) {
	s := schema{"a.proto": strings.Replace(header, `option go_package = "example.com/x"; `, "", 1) + "package a; " + strings.Replace(user, "get: {}", "", 1)}
	has(t, write(t, request(t, s, "", every)), "\ttypeName: 'a.User',", "\tkey: 'id',")
}

// A member of a proto3 `optional` is of a oneof the compiler made up, and is a
// property all the same.
func TestOptionalIsNoOneof(t *testing.T) {
	s := schema{"a.proto": `syntax = "proto3"; package a; import "orm.proto";
		message User {
			string id = 1 [(orm.field) = {key: true}];
			optional bytes value_of = 2 [(orm.field) = {type: TYPE_UUID}];
			option (orm.message) = {rpc: {}};
		}`}
	has(t, write(t, request(t, s, "", every)), "\tids: ['valueOf$'],")
}

func TestNotARequest(t *testing.T) {
	if err := run(strings.NewReader("no request"), io.Discard, io.Discard); err == nil {
		t.Error("read as a request")
	}
}

func TestEditions(t *testing.T) {
	res := respond(&pluginpb.CodeGeneratorRequest{}, io.Discard)
	if res.GetMaximumEdition() != int32(descriptorpb.Edition_EDITION_2024) {
		t.Errorf("maximum edition %d", res.GetMaximumEdition())
	}
}
