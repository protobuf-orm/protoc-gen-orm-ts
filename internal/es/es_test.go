package es

import (
	"maps"
	"testing"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/descriptorpb"
)

func file(t *testing.T, f *descriptorpb.FileDescriptorProto) protoreflect.FileDescriptor {
	t.Helper()
	fd, err := protodesc.NewFile(f, nil)
	if err != nil {
		t.Fatal(err)
	}
	return fd
}

// The names are what protoCamelCase and safeObjectProperty of
// @bufbuild/protobuf 2.17.0 answered, which `localName` is made of.
func TestProperty(t *testing.T) {
	for _, c := range []struct{ name, property, member string }{
		{"id", "id", "id"},
		{"stock_code", "stockCode", "stockCode"},
		{"userID", "userID", "userID"},
		{"_id", "Id", "Id"},
		{"id_", "id", "id"},
		{"a__b", "aB", "aB"},
		{"a_1b", "a1b", "a1b"},
		{"a1_b", "a1B", "a1B"},
		{"X_Y", "XY", "XY"},
		{"to_JSON", "toJSON$", "toJSON"},
		{"toJSON", "toJSON$", "toJSON"},
		{"to_string", "toString$", "toString"},
		{"to_String", "toString$", "toString"},
		{"value_of", "valueOf$", "valueOf"},
		{"constructor", "constructor$", "constructor"},
		{"has_own_property", "hasOwnProperty", "hasOwnProperty"},
		{"__proto__", "Proto", "Proto"},
		{"default", "default", "default"},
		{"prototype", "prototype", "prototype"},
	} {
		field := func(n int32) *descriptorpb.FieldDescriptorProto {
			return &descriptorpb.FieldDescriptorProto{
				Name:   proto.String(c.name),
				Number: proto.Int32(n),
				Label:  descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL.Enum(),
				Type:   descriptorpb.FieldDescriptorProto_TYPE_STRING.Enum(),
				// It has no say.
				JsonName: proto.String("other"),
			}
		}
		member := field(1)
		member.OneofIndex = proto.Int32(0)
		fd := file(t, &descriptorpb.FileDescriptorProto{
			Name:   proto.String("a.proto"),
			Syntax: proto.String("proto3"),
			MessageType: []*descriptorpb.DescriptorProto{
				{Name: proto.String("Plain"), Field: []*descriptorpb.FieldDescriptorProto{field(1)}},
				{
					Name:      proto.String("Oneof"),
					Field:     []*descriptorpb.FieldDescriptorProto{member},
					OneofDecl: []*descriptorpb.OneofDescriptorProto{{Name: proto.String("one_of_them")}},
				},
			},
		})
		if got := Property(fd.Messages().Get(0).Fields().Get(0)); got != c.property {
			t.Errorf("%s: property %s, want %s", c.name, got, c.property)
		}
		if got := Property(fd.Messages().Get(1).Fields().Get(0)); got != c.member {
			t.Errorf("%s: member %s, want %s", c.name, got, c.member)
		}
	}
}

func TestModule(t *testing.T) {
	for _, c := range []struct{ dir, file, want string }{
		{".", "a.proto", "./a_pb"},
		{".", "a/b/c.proto", "./a/b/c_pb"},
		{".", "a/b_svc.g.proto", "./a/b_svc.g_pb"},
		{"gen", "a/b.proto", "./gen/a/b_pb"},
		{"..", "a/b.proto", "../a/b_pb"},
		{"../gen/", "a/b.proto", "../gen/a/b_pb"},
		{".", "..a/b.proto", "./..a/b_pb"},
	} {
		fd := file(t, &descriptorpb.FileDescriptorProto{Name: proto.String(c.file)})
		if got := Module(c.dir, fd); got != c.want {
			t.Errorf("%s in %s: %s, want %s", c.file, c.dir, got, c.want)
		}
	}
}

// The names are the constants protoc-gen-es 2.17.0 wrote for a file of these
// declarations.
func TestNamesOf(t *testing.T) {
	msg := func(name string, nested ...*descriptorpb.DescriptorProto) *descriptorpb.DescriptorProto {
		return &descriptorpb.DescriptorProto{Name: proto.String(name), NestedType: nested}
	}
	fd := file(t, &descriptorpb.FileDescriptorProto{
		Name:    proto.String("a-b/c.g.proto"),
		Package: proto.String("p.q"),
		MessageType: []*descriptorpb.DescriptorProto{
			msg("User"),
			msg("UserSchema"),
			msg("Outer", msg("Inner"), msg("Service")),
			msg("Outer_Inner"),
			msg("Object"),
			msg("file_a_b_c_g"),
		},
		Service: []*descriptorpb.ServiceDescriptorProto{
			{Name: proto.String("UserService")},
			{Name: proto.String("Outer_Service")},
			{Name: proto.String("Partial")},
		},
	})
	want := Names{
		"p.q.User":          "UserSchema$",
		"p.q.UserSchema":    "UserSchemaSchema",
		"p.q.Outer":         "OuterSchema",
		"p.q.Outer.Inner":   "Outer_InnerSchema",
		"p.q.Outer.Service": "Outer_ServiceSchema",
		"p.q.Outer_Inner":   "Outer_InnerSchema$",
		"p.q.Object":        "ObjectSchema",
		"p.q.file_a_b_c_g":  "file_a_b_c_gSchema",
		"p.q.UserService":   "UserService",
		"p.q.Outer_Service": "Outer_Service$",
		"p.q.Partial":       "Partial$",
	}
	if got := NamesOf(fd); !maps.Equal(got, want) {
		t.Errorf("got %v\nwant %v", got, want)
	}
}
