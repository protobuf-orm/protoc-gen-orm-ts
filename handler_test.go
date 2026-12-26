package main

import (
	"strings"
	"testing"

	"google.golang.org/protobuf/compiler/protogen"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/descriptorpb"
	"google.golang.org/protobuf/types/pluginpb"

	"github.com/protobuf-orm/protobuf-orm/ormpb"
)

// What a schema that the plugin fails on, or once did, is answered with. The
// schemas are built here rather than kept under examples/proto, since `buf
// generate` runs this plugin over everything there, and the service generator
// as well, which would write a contract of its own beside one of these.

func field(name string, number int32, opts *ormpb.FieldOptions) *descriptorpb.FieldDescriptorProto {
	o := &descriptorpb.FieldOptions{}
	if opts != nil {
		proto.SetExtension(o, ormpb.E_Field, opts)
	}
	return &descriptorpb.FieldDescriptorProto{
		Name:    proto.String(name),
		Number:  proto.Int32(number),
		Label:   descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL.Enum(),
		Type:    descriptorpb.FieldDescriptorProto_TYPE_STRING.Enum(),
		Options: o,
	}
}

func key(name string, number int32) *descriptorpb.FieldDescriptorProto {
	return field(name, number, ormpb.FieldOptions_builder{Key: proto.Bool(true)}.Build())
}

// message is a field that is a message; `typ` is its full name.
func message(name string, number int32, typ string) *descriptorpb.FieldDescriptorProto {
	f := field(name, number, nil)
	f.Type = descriptorpb.FieldDescriptorProto_TYPE_MESSAGE.Enum()
	f.TypeName = proto.String("." + typ)
	return f
}

func edge(name string, number int32, typ string, opts *ormpb.EdgeOptions) *descriptorpb.FieldDescriptorProto {
	f := message(name, number, typ)
	proto.SetExtension(f.Options, ormpb.E_Edge, opts)
	return f
}

func entity(name string, fields ...*descriptorpb.FieldDescriptorProto) *descriptorpb.DescriptorProto {
	o := &descriptorpb.MessageOptions{}
	proto.SetExtension(o, ormpb.E_Message, ormpb.MessageOptions_builder{
		Rpc: ormpb.RpcOptions_builder{Get: &ormpb.RpcGet{}}.Build(),
	}.Build())
	return &descriptorpb.DescriptorProto{Name: proto.String(name), Field: fields, Options: o}
}

func file(path string, pkg string, msgs ...*descriptorpb.DescriptorProto) *descriptorpb.FileDescriptorProto {
	return &descriptorpb.FileDescriptorProto{
		Name:        proto.String(path),
		Package:     proto.String(pkg),
		Dependency:  []string{"orm.proto"},
		Syntax:      proto.String("proto3"),
		Options:     &descriptorpb.FileOptions{GoPackage: proto.String("example.com/" + pkg)},
		MessageType: msgs,
	}
}

// contract is the contract of the entities of `f`, as far as this plugin reads
// one: each entity's service with its Get, whose reference has the key alone.
func contract(f *descriptorpb.FileDescriptorProto) *descriptorpb.FileDescriptorProto {
	pkg := f.GetPackage()
	v := file(strings.TrimSuffix(f.GetName(), ".proto")+"_svc.g.proto", pkg)
	v.Dependency = []string{f.GetName()}
	for _, m := range f.GetMessageType() {
		n := m.GetName()
		ref := field(m.GetField()[0].GetName(), 1, nil)
		ref.OneofIndex = proto.Int32(0)
		v.MessageType = append(v.MessageType,
			&descriptorpb.DescriptorProto{
				Name:      proto.String(n + "Ref"),
				Field:     []*descriptorpb.FieldDescriptorProto{ref},
				OneofDecl: []*descriptorpb.OneofDescriptorProto{{Name: proto.String("key")}},
			},
			&descriptorpb.DescriptorProto{
				Name:  proto.String(n + "GetRequest"),
				Field: []*descriptorpb.FieldDescriptorProto{message("ref", 1, pkg+"."+n+"Ref")},
			},
		)
		v.Service = append(v.Service, service(n+"Service", "Get", pkg+"."+n+"GetRequest", pkg+"."+n))
	}
	return v
}

func service(name string, method string, in string, out string) *descriptorpb.ServiceDescriptorProto {
	return &descriptorpb.ServiceDescriptorProto{
		Name: proto.String(name),
		Method: []*descriptorpb.MethodDescriptorProto{{
			Name:       proto.String(method),
			InputType:  proto.String("." + in),
			OutputType: proto.String("." + out),
		}},
	}
}

// run hands the files to the plugin as protoc would, and is what it answers:
// the files it wrote by their names, or the error it failed with.
func run(t *testing.T, files ...*descriptorpb.FileDescriptorProto) (map[string]string, string) {
	t.Helper()

	seen := map[string]bool{}
	fds := []*descriptorpb.FileDescriptorProto{}
	var collect func(fd protoreflect.FileDescriptor)
	collect = func(fd protoreflect.FileDescriptor) {
		if seen[fd.Path()] {
			return
		}
		seen[fd.Path()] = true
		for i := range fd.Imports().Len() {
			collect(fd.Imports().Get(i).FileDescriptor)
		}
		fds = append(fds, protodesc.ToFileDescriptorProto(fd))
	}
	collect(ormpb.File_orm_proto)

	paths := []string{}
	for _, f := range files {
		fds = append(fds, f)
		paths = append(paths, f.GetName())
	}

	p, err := protogen.Options{}.New(&pluginpb.CodeGeneratorRequest{
		FileToGenerate: paths,
		ProtoFile:      fds,
	})
	if err != nil {
		t.Fatalf("protogen: %s", err)
	}

	h := Handler{}
	if err := h.Run(p); err != nil {
		p.Error(err)
	}

	res := p.Response()
	out := map[string]string{}
	for _, f := range res.GetFile() {
		out[f.GetName()] = f.GetContent()
	}
	return out, res.GetError()
}

// generates is what the plugin writes for files it is to take.
func generates(t *testing.T, files ...*descriptorpb.FileDescriptorProto) map[string]string {
	t.Helper()
	out, err := run(t, files...)
	if err != "" {
		t.Fatalf("refused: %s", err)
	}
	return out
}

func contains(t *testing.T, what string, v string, wants ...string) {
	t.Helper()
	for _, want := range wants {
		if !strings.Contains(v, want) {
			t.Errorf("%s has no %q:\n%s", what, want, v)
		}
	}
}

// An edge of a one-to-one is unique, so it is among the entity's keys, and no
// member of its reference: there is nothing a get by it could be asked with.
// The service generator refuses such an entity, so the contract is one that is
// written by hand.
func TestAGetIsNotByAnEdge(t *testing.T) {
	f := file("t/a.proto", "t",
		entity("Profile", key("id", 1), edge("account", 2, "t.Account", &ormpb.EdgeOptions{})),
		entity("Account", key("id", 1), edge("profile", 2, "t.Profile", ormpb.EdgeOptions_builder{
			From: ormpb.Ref_builder{Name: "account", Number: 2}.Build(),
		}.Build())),
	)
	out := generates(t, f, contract(f))

	v := out["t/account.db.g.ts"]
	contains(t, "account.db.g.ts", v,
		`export const Schema = "&id,&profile.id" as const;`,
		`case "id": {`,
	)
	if strings.Contains(v, `case "profile"`) {
		t.Errorf("a case no reference has:\n%s", v)
	}
}

// A service is an entity's by its name, and one that is not named so is no
// business of the plugin's, though a file it is given has it.
func TestAServiceThatIsNotNamedForAnEntityIsPassedOver(t *testing.T) {
	f := file("t/a.proto", "t", entity("Account", key("id", 1)))
	want := generates(t, f, contract(f))

	for _, name := range []string{"Health", "Service", "ServiceDesk"} {
		t.Run(name, func(t *testing.T) {
			health := file("t/health.proto", "t",
				&descriptorpb.DescriptorProto{Name: proto.String("PingRequest")},
				&descriptorpb.DescriptorProto{Name: proto.String("PingResponse")},
			)
			health.Service = []*descriptorpb.ServiceDescriptorProto{
				service(name, "Ping", "t.PingRequest", "t.PingResponse"),
			}

			got := generates(t, f, contract(f), health)
			for path := range want {
				if got[path] != want[path] {
					t.Errorf("%s is not as it is without the service:\n%s", path, got[path])
				}
			}
			if len(got) != len(want) {
				t.Errorf("%d files were written, want %d", len(got), len(want))
			}
		})
	}
}

// The other names a `db.g.ts` exports are taken by entities of
// examples/proto/names. An entity of this one cannot stand beside a `Db`,
// whose service is named the same.
func TestAnEntityNamedAsTheServicesOfThePackage(t *testing.T) {
	f := file("t/a.proto", "t", entity("DbService", key("id", 1)))
	contains(t, "db.g.ts", generates(t, f, contract(f))["t/db.g.ts"],
		`import * as DbService$ from "./dbservice.db.g.ts";`,
		`export const DbService = {`,
		`	[DbService$.TableName]: DbService$.TableService,`,
	)
}

// What a generator refuses is the answer of the plugin, and nothing is
// written: protoc has no other way to learn that something is missing.
func TestNamesThatComeToOneAreRefused(t *testing.T) {
	t.Run("two entities of one file", func(t *testing.T) {
		f := file("t/a.proto", "t", entity("UserGroup", key("id", 1)), entity("Usergroup", key("id", 1)))
		out, err := run(t, f, contract(f))
		contains(t, "the error", err,
			"t.Usergroup: its table is written to usergroup.db.g.ts, as that of t.UserGroup is: name one of them otherwise")
		if len(out) > 0 {
			t.Errorf("%d files were written", len(out))
		}
	})

	t.Run("two entities, of which one has no table", func(t *testing.T) {
		f := file("t/a.proto", "t", entity("UserGroup", key("id", 1)))
		other := file("t/b.proto", "t", entity("Usergroup", key("id", 1)))
		generates(t, f, contract(f), other)
	})

	t.Run("two services of one name", func(t *testing.T) {
		f := file("t/a.proto", "t", entity("User", key("id", 1)))
		svc := contract(f)
		svc.Service = append(svc.Service, service("userService", "Get", "t.UserGetRequest", "t.User"))
		out, err := run(t, f, svc)
		contains(t, "the error", err,
			`t.userService: the client calls it "user", as it does t.UserService: name one of them otherwise`)
		if len(out) > 0 {
			t.Errorf("%d files were written", len(out))
		}
	})
}

// What a package is given does not depend on what else is in the run: buf runs
// the plugin once for each directory, or once for them all, as it is told.
func TestEachPackageIsWrittenAsThoughAlone(t *testing.T) {
	a := file("a/user.proto", "a", entity("User", key("id", 1), field("only_in_a", 2, nil)))
	b := file("b/user.proto", "b", entity("User", key("slug", 1), field("only_in_b", 2, nil)))

	want := generates(t, a, contract(a))
	for path, v := range generates(t, b, contract(b)) {
		want[path] = v
	}
	if len(want) != 6 {
		t.Fatalf("the packages have %d files alone, want 6", len(want))
	}

	// The schemas first and the contracts after, so that nothing can be had by
	// taking a file for a package.
	got := generates(t, a, b, contract(a), contract(b))
	for path := range want {
		if got[path] != want[path] {
			t.Errorf("%s is not as it is alone:\n%s", path, got[path])
		}
	}
	if len(got) != len(want) {
		t.Errorf("%d files were written, want %d", len(got), len(want))
	}
}

// What protobuf-es writes is beside the `.proto`, and what this plugin writes
// is where the package is named, so one is imported from wherever the other is.
func TestAnImportIsFromWhereTheFileIs(t *testing.T) {
	for _, c := range []struct{ pkg, path, dir, from string }{
		{"t", "t/a.proto", "t/", "./"},
		{"acme.v1", "acme/v1/a.proto", "acme/v1/", "./"},
		{"acme.v1", "t/a.proto", "acme/v1/", "../../t/"},
		{"acme.v1", "acme/a.proto", "acme/v1/", "../"},
		{"acme", "acme/v1/a.proto", "acme/", "./v1/"},
		{"acme", "a.proto", "acme/", "../"},
		{"", "a.proto", "", "./"},
		{"", "t/a.proto", "", "./t/"},
	} {
		t.Run(c.pkg+" in "+c.path, func(t *testing.T) {
			f := file(c.path, c.pkg, entity("Account", key("id", 1)))
			svc := contract(f)
			if c.pkg == "" {
				// A name of no package has no dot to begin with.
				f.Package, svc.Package = nil, nil
				for _, m := range svc.GetMessageType() {
					for _, p := range m.GetField() {
						if p.TypeName != nil {
							p.TypeName = proto.String(strings.TrimPrefix(p.GetTypeName(), "."))
						}
					}
				}
				for _, m := range svc.GetService()[0].GetMethod() {
					m.InputType = proto.String(strings.TrimPrefix(m.GetInputType(), "."))
					m.OutputType = proto.String(strings.TrimPrefix(m.GetOutputType(), "."))
				}
			}

			out := generates(t, f, svc)
			contains(t, c.dir+"account.db.g.ts", out[c.dir+"account.db.g.ts"],
				`import { type Account, AccountSchema } from "`+c.from+`a_pb.ts"`,
				`import type { AccountGetRequestSchema } from "`+c.from+`a_svc.g_pb.ts"`,
				`import type { AccountServiceClient } from "./client.g"`,
			)
			contains(t, c.dir+"client.g.ts", out[c.dir+"client.g.ts"],
				`import { AccountService } from "`+c.from+`a_svc.g_pb.ts";`,
				`["`+strings.TrimPrefix(c.pkg+".AccountService", ".")+`"]: {`,
			)
		})
	}
}
