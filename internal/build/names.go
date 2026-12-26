package build

import "strings"

// PropName is what protobuf-es calls the property of a message that is the
// field `name`, which is also the `case` of a oneof whose member it is.
//
// Everything the plugin writes names a field by it: what is stored is the
// message with its keys converted, so the schema of the table, the conversions
// and the queries all speak of the properties of that message, and a name of
// their own is one nothing is stored under.
//
// It is not the field's JSON name, though it is as a rule the same: protobuf-es
// goes by the field's name whatever `json_name` says, and has a `$` after a
// name every object already has. It is `protoCamelCase` and
// `safeObjectProperty` of @bufbuild/protobuf, and not a camel-casing of our
// own choosing, which would find words where that one finds none (`userID`).
func PropName(name string) string {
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

	v := b.String()
	switch v {
	case "constructor", "toString", "toJSON", "valueOf":
		return v + "$"
	}
	return v
}

// reserved are the names a constant of a module cannot have: the words of the
// language, with the ones it has in strict mode, which a module is in, and the
// two globals TypeScript does not let a declaration hide.
var reserved = map[string]bool{}

func init() {
	for _, v := range strings.Fields(`
		break case catch class const continue debugger default delete do else
		enum export extends false finally for function if import in instanceof
		new null return super switch this throw true try typeof var void while
		with

		implements interface let package private protected public static yield
		await arguments eval

		undefined globalThis
	`) {
		reserved[v] = true
	}
}

// IsReserved reports whether `name` is one a constant cannot be given.
func IsReserved(name string) bool {
	return reserved[name]
}

// TypeName is what protobuf-es calls the type of the message `name`: what it
// is named, with a `$` after the few names protobuf-es does not give a type.
// The rest of those it lists no entity can have, being no name of a Go type.
func TypeName(name string) string {
	switch name {
	case "Object", "Partial", "Uint8Array":
		return name + "$"
	}
	return name
}
