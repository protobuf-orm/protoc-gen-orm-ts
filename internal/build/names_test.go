package build

import "testing"

func TestPropName(t *testing.T) {
	for _, c := range []struct{ name, want string }{
		{"id", "id"},
		{"email_address", "emailAddress"},
		{"_private", "Private"},
		{"trailing_", "trailing"},
		{"two__scores", "twoScores"},
		{"line_2_x", "line2X"},
		{"line2x", "line2x"},
		{"userID", "userID"},
		{"HTTPServer", "HTTPServer"},
		{"to_string", "toString$"},
		{"constructor", "constructor$"},
	} {
		if got := PropName(c.name); got != c.want {
			t.Errorf("PropName(%q) = %q, want %q", c.name, got, c.want)
		}
	}
}
