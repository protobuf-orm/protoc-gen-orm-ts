// Package es knows what protoc-gen-es (v2) calls what it writes: the module of
// a file, the constant of a descriptor and the property of a field.
//
// These are rules mirrored rather than chosen. A name got wrong is seldom seen
// where it is written, a property being a string in a declaration, so each is
// written once, here, and the tests hold it to what protoc-gen-es answered.
package es

import (
	"fmt"
	"path"
	"strings"

	"google.golang.org/protobuf/reflect/protoreflect"
)

// Property is the `localName` of the field: what its message has it under, or,
// for the member of a oneof, the `case` the oneof has.
//
// It goes by the field's name whatever its `json_name` says, and has a `$`
// after a name every object already has. The member of a oneof has none, being
// no property of anything.
func Property(f protoreflect.FieldDescriptor) string {
	v := camel(string(f.Name()))
	if InOneof(f) {
		return v
	}
	switch v {
	case "constructor", "toString", "toJSON", "valueOf":
		return v + "$"
	}
	return v
}

// InOneof is whether the field is the member of a oneof somebody wrote, and so
// no property of its message.
func InOneof(f protoreflect.FieldDescriptor) bool {
	o := f.ContainingOneof()
	return o != nil && !o.IsSynthetic()
}

// camel is protoCamelCase of @bufbuild/protobuf. It is not a camel-casing that
// finds words: `userID` stays as it is, and `_id` is `Id`.
func camel(name string) string {
	b := strings.Builder{}
	upper := false
	for _, c := range []byte(name) {
		if c == '_' {
			upper = true
			continue
		}
		if upper && 'a' <= c && c <= 'z' {
			c -= 'a' - 'A'
		}
		upper = false
		b.WriteByte(c)
	}
	return b.String()
}

// Module is the module of the file, without an extension, as a path that is
// relative to the module importing it, `dir` being where protoc-gen-es writes
// relative to that.
//
// Only `.proto` is cut: `a_svc.g.proto` is written to `a_svc.g_pb.ts`.
func Module(dir string, file protoreflect.FileDescriptor) string {
	v := path.Join(dir, strings.TrimSuffix(file.Path(), ".proto")+"_pb")
	if strings.HasPrefix(v, "../") {
		return v
	}
	return "./" + v
}

// Names are the constants of the descriptors that one file declares.
type Names map[protoreflect.FullName]string

// NamesOf answers the constants of the messages and services of the file.
//
// The constant of `User` is `UserSchema`, unless the file has a type of that
// name: every type is named first, and what then meets a name that is taken
// has a `$` put after it, then `$1`, `$2` and so on. So a name cannot be told
// from its message alone, and all of the file is gone through as protoc-gen-es
// goes through it, in its order.
func NamesOf(file protoreflect.FileDescriptor) Names {
	vs := declarations(file)
	taken := map[string]bool{}
	take := func(ideal string) string {
		v := ideal
		for i := 1; taken[safe(v)]; i++ {
			v = ideal + "$"
			if i > 1 {
				v += fmt.Sprint(i - 1)
			}
		}
		v = safe(v)
		taken[v] = true
		return v
	}

	for _, d := range vs {
		if isType(d) {
			take(identifier(d))
		}
	}

	names := Names{}
	take("file_" + sanitize(strings.TrimSuffix(file.Path(), ".proto")))
	for _, d := range vs {
		v := identifier(d)
		if isType(d) {
			v += "Schema"
		}
		names[d.FullName()] = take(v)
	}
	return names
}

func isType(d protoreflect.Descriptor) bool {
	switch d.(type) {
	case protoreflect.MessageDescriptor, protoreflect.EnumDescriptor:
		return true
	}
	return false
}

// identifier is the name of the declaration in its package, a nesting `.`
// written `_`.
func identifier(d protoreflect.Descriptor) string {
	v := string(d.FullName())
	if pkg := string(d.ParentFile().Package()); pkg != "" {
		v = strings.TrimPrefix(v, pkg+".")
	}
	return strings.ReplaceAll(v, ".", "_")
}

// sanitize writes every run of what an identifier cannot have as one `_`.
func sanitize(v string) string {
	b := strings.Builder{}
	run := false
	for _, c := range v {
		if c == '_' || '0' <= c && c <= '9' || 'a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' {
			b.WriteRune(c)
			run = false
			continue
		}
		if !run {
			b.WriteByte('_')
		}
		run = true
	}
	return b.String()
}

// declarations is nestedTypes of @bufbuild/protobuf, in its order.
func declarations(file protoreflect.FileDescriptor) []protoreflect.Descriptor {
	vs := []protoreflect.Descriptor{}
	var message func(m protoreflect.MessageDescriptor)
	message = func(m protoreflect.MessageDescriptor) {
		for i := range m.Messages().Len() {
			// The entry of a map is no message to protobuf-es.
			if n := m.Messages().Get(i); !n.IsMapEntry() {
				vs = append(vs, n)
				message(n)
			}
		}
		for i := range m.Enums().Len() {
			vs = append(vs, m.Enums().Get(i))
		}
		for i := range m.Extensions().Len() {
			vs = append(vs, m.Extensions().Get(i))
		}
	}
	for i := range file.Messages().Len() {
		m := file.Messages().Get(i)
		vs = append(vs, m)
		message(m)
	}
	for i := range file.Enums().Len() {
		vs = append(vs, file.Enums().Get(i))
	}
	for i := range file.Services().Len() {
		vs = append(vs, file.Services().Get(i))
	}
	for i := range file.Extensions().Len() {
		vs = append(vs, file.Extensions().Get(i))
	}
	return vs
}

// safe is safeIdentifier of @bufbuild/protoplugin.
func safe(name string) string {
	if reserved[name] {
		return name + "$"
	}
	return name
}

var reserved = map[string]bool{}

func init() {
	for _, v := range strings.Fields(`
		break case catch class const continue debugger default delete do else
		export extends false finally for function if import in instanceof new
		null return super switch this throw true try typeof var void while with
		yield

		enum implements interface let package private protected public static

		Object bigint number boolean string object globalThis Uint8Array Partial
	`) {
		reserved[v] = true
	}
}
