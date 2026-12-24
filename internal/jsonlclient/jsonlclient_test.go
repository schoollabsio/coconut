package jsonlclient

import (
	"testing"
)

// sameSet reports whether a and b contain the same elements, ignoring
// order (duplicates must match). MergedEnv appends override entries in
// map order, so tests compare unordered.
func sameSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	counts := map[string]int{}
	for _, s := range a {
		counts[s]++
	}
	for _, s := range b {
		counts[s]--
		if counts[s] < 0 {
			return false
		}
	}
	return true
}

func TestMergedEnv(t *testing.T) {
	tests := []struct {
		name  string
		base  []string
		extra []string
		want  []string
	}{
		{
			name:  "nil inputs",
			base:  nil,
			extra: nil,
			want:  []string{},
		},
		{
			name:  "base kept, extra appended",
			base:  []string{"A=1", "B=2"},
			extra: []string{"C=3"},
			want:  []string{"A=1", "B=2", "C=3"},
		},
		{
			name:  "extra overrides same key without duplicating",
			base:  []string{"A=1", "B=2"},
			extra: []string{"A=9"},
			want:  []string{"B=2", "A=9"},
		},
		{
			name:  "duplicate base keys removed when overridden",
			base:  []string{"A=1", "A=2", "B=3"},
			extra: []string{"A=9"},
			want:  []string{"B=3", "A=9"},
		},
		{
			name:  "malformed extra entries are silently dropped",
			base:  []string{"A=1"},
			extra: []string{"noequals", "=novalue", "D=4"},
			want:  []string{"A=1", "D=4"},
		},
		{
			name:  "malformed base entries pass through unchanged",
			base:  []string{"noequals", "=novalue", "A=1"},
			extra: nil,
			want:  []string{"noequals", "=novalue", "A=1"},
		},
		{
			name:  "empty extra is a copy of base",
			base:  []string{"A=1", "B=2"},
			extra: []string{},
			want:  []string{"A=1", "B=2"},
		},
		{
			name:  "empty key in extra is dropped",
			base:  nil,
			extra: []string{"=v"},
			want:  []string{},
		},
		{
			name:  "extra overrides absent key",
			base:  nil,
			extra: []string{"A=1", "B=2"},
			want:  []string{"A=1", "B=2"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := MergedEnv(tt.base, tt.extra)
			if !sameSet(got, tt.want) {
				t.Errorf("MergedEnv(%q, %q) = %q, want unordered-equal to %q",
					tt.base, tt.extra, got, tt.want)
			}
		})
	}
}

func TestTrimLine(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want string
	}{
		{name: "single newline", in: "x\n", want: "x"},
		{name: "newline carriage return", in: "x\r\n", want: "x"},
		{name: "multiple trailing newlines and CRs are all stripped", in: "x\r\n\n\r", want: "x"},
		{name: "no trailing newline", in: "x", want: "x"},
		{name: "interior newlines preserved", in: "a\nb\n", want: "a\nb"},
		{name: "all newline bytes yields empty", in: "\n\r\n", want: ""},
		{name: "empty input", in: "", want: ""},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := string(trimLine([]byte(tt.in)))
			if got != tt.want {
				t.Errorf("trimLine(%q) = %q, want %q", tt.in, got, tt.want)
			}
		})
	}
}
